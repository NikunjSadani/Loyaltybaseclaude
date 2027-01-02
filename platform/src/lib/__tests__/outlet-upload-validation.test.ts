// @vitest-environment node
/**
 * Outlet Upload Validation — Pure Logic Tests
 *
 * Tests cover the upload flows:
 *   O1–O5   : Header validation (outlet master)
 *   O6–O14  : Row validation — happy paths (outlet master — CREATE)
 *   O15–O26 : Row validation — error cases (outlet master — CREATE)
 *   O31–O35 : Re-KYC flag upload validation
 *   O36, O38: Utility functions
 *   O41–O42 : Re-KYC flag header validation
 *   O43–O53 : Outlet deactivation validation
 *   O54     : Outlet addition — outlet ID accepts any characters (owner 2026-06-26)
 *   O57     : Re-KYC — outlet with kycStatus=NOT_STARTED is rejected (H3 fix)
 *   O70–O78 : Outlet master — UPDATE and REACTIVATE (upsert behaviour)
 *   O79     : Outlet master — summary counts creates/updates/reactivates
 *   O80–O81 : Re-KYC — Outlet Name as a flaggable field
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// The outlet-upload validator reads the per-tenant UPI gate via getGifsySettings()
// (salesApp.upiEnabled). Mock it so the Payout-Method UPI-under-tenant-off reject is
// deterministic and no background /api/settings refresh fires under jsdom.
const { gifsyMock } = vi.hoisted(() => ({ gifsyMock: { upiEnabled: false } }));
vi.mock('@/lib/gifsy-settings', () => ({
  getGifsySettings: () => ({ salesApp: { upiEnabled: gifsyMock.upiEnabled } }),
}));

import {
  OUTLET_UPLOAD_HEADERS,
  OPTIONAL_OUTLET_HEADERS,
  REKYC_FLAG_HEADERS,
  REKYC_FIELD_KEYS,
  DEACTIVATE_HEADERS,
  validateOutletUploadHeaders,
  validateReKYCFlagHeaders,
  validateDeactivateHeaders,
  validateOutletUpload,
  validateReKYCFlagUpload,
  validateDeactivateUpload,
  validateParkUpload,
  validateUnparkUpload,
  parseOutletUploadRows,
  parseReKYCFlagRows,
  parseDeactivateRows,
  getOutletAdditionTemplateData,
  getParkTemplateData,
  getUnparkTemplateData,
  buildOutletUploadErrorReport,
  isYes,
  REKYC_PAYMENT_COLUMN,
  reKycPaymentCell,
  getReKYCFlagTemplateData,
  generateOutletGuideHtml,
  buildReKYCErrorReport,
  REKYC_OLD_TEMPLATE_NOTICE,
  REKYC_CHEQUE_MERGED_WARNING,
} from '../outlet-upload';
import type { OutletTypeOption } from '../outlet-upload';
import type {
  OutletUploadRow,
  ReKYCFlagRow,
  OutletRecord,
} from '@/types';
import { KYCStatus } from '@/types';
import { MOCK_EMPLOYEES, DEOLEO_HIERARCHY } from '../employee-hierarchy';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const LEAF_ROLE_CODE = 'XSR'; // for Deoleo

const VALID_PROGRAMS   = ['Trade Loyalty', 'Gold Programme'];
const VALID_CATEGORIES = ['Premium', 'Standard', 'Economy'];
// The tenant's enabled outlet types (in production these come from the backend's
// OutletTypeClientConfig; here a fixed set exercises the validation logic).
const VALID_OUTLET_TYPES = ['SSS', 'WHOLESALER', 'SUB_STOCKIST', 'SSS_TOT'];

/** Build a minimal valid outlet upload row (for CREATE — new outlet) */
function makeRow(overrides: Partial<OutletUploadRow> = {}): OutletUploadRow {
  return {
    rowNum:          2,
    outletId:        'OUT-TEST-001',
    outletName:      'Verma Traders',
    programName:     'Trade Loyalty',
    programCategory: 'Standard',
    outletType:      'SSS',
    beat:            'Andheri Beat',
    distributorId:   'DIST-01',
    distributorName: 'ABC Distributors',
    metro:           'Yes',
    city:            'Mumbai',
    state:           'Maharashtra',
    zone:            '',
    xsrId:           'ISR-M001',  // must be a leaf in MOCK_EMPLOYEES
    payoutMethod:    '',
    parentId:        '',
    ...overrides,
  };
}

// Keep the UPI gate OFF by default; the UPI-enabled cases flip it explicitly.
beforeEach(() => {
  gifsyMock.upiEnabled = false;
});

/**
 * Existing outlets for Re-KYC tests (needs kycStatus).
 * Also used as the existingOutlets arg for re-KYC validation.
 */
const EXISTING_OUTLETS: Pick<OutletRecord, 'outletId' | 'kycStatus'>[] = [
  { outletId: 'OUT-2026-K01',    kycStatus: KYCStatus.APPROVED      },
  { outletId: 'OUT-2026-K02',    kycStatus: KYCStatus.APPROVED      },
  { outletId: 'OUT-2026-K03',    kycStatus: KYCStatus.APPROVED      },
  { outletId: 'OUT-NOT-STARTED', kycStatus: KYCStatus.NOT_STARTED   },
];

/**
 * Existing outlets for outlet master (upsert) tests (needs isActive).
 */
const OUTLET_UPLOAD_EXISTING: Pick<OutletRecord, 'outletId' | 'isActive'>[] = [
  { outletId: 'OUT-ACTIVE-01',   isActive: true  },
  { outletId: 'OUT-ACTIVE-02',   isActive: true  },
  { outletId: 'OUT-INACTIVE-01', isActive: false },
];

// ─── O1–O5: Header validation — outlet master ────────────────────────────────

describe('outlet master header validation', () => {
  it('O1 — accepts exact required headers', () => {
    expect(validateOutletUploadHeaders(OUTLET_UPLOAD_HEADERS)).toBeNull();
  });

  it('O2 — accepts headers with extra columns (superset)', () => {
    expect(validateOutletUploadHeaders([...OUTLET_UPLOAD_HEADERS, 'Extra Column'])).toBeNull();
  });

  it('O3 — rejects when a required header is missing', () => {
    const without = OUTLET_UPLOAD_HEADERS.filter(h => h !== 'XSR ID');
    expect(validateOutletUploadHeaders(without)).toMatch(/XSR ID/);
  });

  it('O4 — lists all missing headers when multiple are absent', () => {
    const without = OUTLET_UPLOAD_HEADERS.filter(h => h !== 'Outlet ID' && h !== 'State');
    const result  = validateOutletUploadHeaders(without);
    expect(result).toMatch(/Outlet ID/);
    expect(result).toMatch(/State/);
  });

  it('O5 — is case-sensitive (lowercase headers rejected)', () => {
    const lower = OUTLET_UPLOAD_HEADERS.map(h => h.toLowerCase());
    expect(validateOutletUploadHeaders(lower)).not.toBeNull();
  });

  it('O5a — Beat and Metro columns are OPTIONAL — absence is accepted (owner 2026-06-25)', () => {
    const without = OUTLET_UPLOAD_HEADERS.filter(h => h !== 'Beat' && h !== 'Metro');
    expect(validateOutletUploadHeaders(without)).toBeNull();
  });
});

// ─── O6–O14: Row validation — happy paths (CREATE) ───────────────────────────

describe('outlet master row validation — happy paths (CREATE)', () => {
  it('O6 — valid RETAILER row creates outlet', () => {
    const result = validateOutletUpload([makeRow()], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.headerError).toBeNull();
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].action).toBe('CREATE');
    expect(result.canProceed).toBe(true);
  });

  it('O7 — valid WHOLESALER row', () => {
    const result = validateOutletUpload([makeRow({ outletType: 'WHOLESALER' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('OK');
  });

  it('O8 — valid SUB_STOCKIST row', () => {
    const result = validateOutletUpload([makeRow({ outletType: 'SUB_STOCKIST' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('OK');
  });

  it('O9 — valid SSS_TOT row', () => {
    const result = validateOutletUpload([makeRow({ outletType: 'SSS_TOT' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('OK');
  });

  it('O10 — metro "No" is accepted', () => {
    const result = validateOutletUpload([makeRow({ metro: 'No' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('OK');
  });

  it('O11 — metro case-insensitive ("yes" and "YES" accepted)', () => {
    const r1 = validateOutletUpload([makeRow({ metro: 'yes' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    const r2 = validateOutletUpload([makeRow({ metro: 'YES' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(r1.rows[0].status).toBe('OK');
    expect(r2.rows[0].status).toBe('OK');
  });

  it('O11b — Program Name & Category are case-INSENSITIVE and canonicalised to the configured spelling', () => {
    const row = makeRow({ programName: 'trade loyalty', programCategory: 'PREMIUM' });
    const result = validateOutletUpload([row], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('OK');
    // The row object is what gets POSTed + stored — it's rewritten to the configured casing.
    expect(row.programName).toBe('Trade Loyalty');
    expect(row.programCategory).toBe('Premium');
  });

  it('O11c — a program genuinely not in the list is still rejected (not just wrong case)', () => {
    const result = validateOutletUpload([makeRow({ programName: 'No Such Program' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.join(' ')).toContain('not in the configured list');
  });

  it('O12 — distributor ID and name are optional (empty accepted)', () => {
    const result = validateOutletUpload([makeRow({ distributorId: '', distributorName: '' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('OK');
  });

  it('O13 — multiple valid rows all pass, summary is correct', () => {
    const rows = [
      makeRow({ outletId: 'OUT-A', rowNum: 2 }),
      makeRow({ outletId: 'OUT-B', rowNum: 3 }),
      makeRow({ outletId: 'OUT-C', rowNum: 4 }),
    ];
    const result = validateOutletUpload(rows, [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.summary.total).toBe(3);
    expect(result.summary.creates).toBe(3);
    expect(result.summary.updates).toBe(0);
    expect(result.summary.reactivates).toBe(0);
    expect(result.summary.errors).toBe(0);
    expect(result.canProceed).toBe(true);
  });

  it('O14 — blank/whitespace-only row is skipped (no error)', () => {
    const blankRow: OutletUploadRow = {
      rowNum: 2, outletId: '', outletName: '', programName: '', programCategory: '',
      outletType: '', beat: '', distributorId: '', distributorName: '', metro: '',
      city: '', state: '', zone: '', xsrId: '', payoutMethod: '', parentId: '',
    };
    const result = validateOutletUpload([blankRow], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows).toHaveLength(0);
  });

  it('O14a — blank Beat and blank Metro are accepted (optional fields, owner 2026-06-25)', () => {
    const result = validateOutletUpload([makeRow({ beat: '', metro: '' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).not.toBe('ERROR');
    expect(result.rows[0].errors.some(e => /beat|metro/i.test(e))).toBe(false);
  });

  it('O14b — a non-Yes/No Metro is still rejected when it IS filled', () => {
    const result = validateOutletUpload([makeRow({ metro: 'Maybe' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].errors.some(e => /metro/i.test(e))).toBe(true);
  });
});

// ─── O82–O88: Payout Method column (per-outlet payout mandate) ───────────────

describe('outlet master — Payout Method column', () => {
  it('O82 — blank Payout Method is accepted (defaults to BANK downstream)', () => {
    const result = validateOutletUpload([makeRow({ payoutMethod: '' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].errors.some(e => /payout/i.test(e))).toBe(false);
  });

  it('O83 — BANK / ANY are accepted case-insensitively', () => {
    for (const v of ['BANK', 'bank', 'Bank', 'ANY', 'any']) {
      const result = validateOutletUpload([makeRow({ payoutMethod: v })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(result.rows[0].status).toBe('OK');
    }
  });

  it('O84 — an invalid non-blank Payout Method is an error', () => {
    const result = validateOutletUpload([makeRow({ payoutMethod: 'CASH' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /payout method .* is invalid/i.test(e))).toBe(true);
  });

  it('O85 — UPI is REJECTED when the tenant has UPI disabled', () => {
    gifsyMock.upiEnabled = false;
    const result = validateOutletUpload([makeRow({ payoutMethod: 'upi' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /UPI is disabled for this tenant/i.test(e))).toBe(true);
  });

  it('O86 — UPI is accepted (case-insensitive) when the tenant has UPI enabled', () => {
    gifsyMock.upiEnabled = true;
    const result = validateOutletUpload([makeRow({ payoutMethod: 'UPI' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('OK');
  });

  it('O87 — ANY is allowed even when UPI is disabled (degrades to bank-only downstream)', () => {
    gifsyMock.upiEnabled = false;
    const result = validateOutletUpload([makeRow({ payoutMethod: 'ANY' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('OK');
  });

  it('O88 — the Payout Method column is included in the template + optional headers', () => {
    expect(OUTLET_UPLOAD_HEADERS).toContain('Payout Method');
    const { headers } = getOutletAdditionTemplateData(VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, LEAF_ROLE_CODE);
    expect(headers).toContain('Payout Method');
    // Absent Payout Method column is accepted (optional).
    const without = OUTLET_UPLOAD_HEADERS.filter(h => h !== 'Payout Method');
    expect(validateOutletUploadHeaders(without)).toBeNull();
  });
});

// ─── O15–O26: Row validation — error cases (CREATE) ──────────────────────────

describe('outlet master row validation — errors (CREATE)', () => {
  it('O15 — missing outlet ID is an error', () => {
    const result = validateOutletUpload([makeRow({ outletId: '' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /outlet id/i.test(e))).toBe(true);
  });

  it('O16 — outlet ID with spaces / special chars is accepted (owner 2026-06-26: no format restriction)', () => {
    const result = validateOutletUpload([makeRow({ outletId: 'OUT 001 @#' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].errors.some(e => /alphanumeric|invalid character/i.test(e))).toBe(false);
  });

  it('O17 — duplicate outlet ID within upload is an error (second row fails)', () => {
    const rows = [
      makeRow({ outletId: 'OUT-DUP', rowNum: 2 }),
      makeRow({ outletId: 'OUT-DUP', rowNum: 3 }),
    ];
    const result = validateOutletUpload(rows, [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    const errors = result.rows.filter(r => r.status === 'ERROR');
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors.some(r => r.errors.some(e => /duplicate/i.test(e)))).toBe(true);
  });

  it('O18 — existing active outlet → action UPDATE, status OK (upsert, not error)', () => {
    const result = validateOutletUpload(
      [makeRow({ outletId: 'OUT-ACTIVE-01', xsrId: 'ISR-M001' })],
      OUTLET_UPLOAD_EXISTING,
      VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].action).toBe('UPDATE');
  });

  it('O19 — missing outlet name is an error for new outlets', () => {
    const result = validateOutletUpload([makeRow({ outletName: '' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /outlet name/i.test(e))).toBe(true);
  });

  it('O20 — invalid outlet type is an error', () => {
    const result = validateOutletUpload([makeRow({ outletType: 'KIRANA' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /outlet type/i.test(e))).toBe(true);
  });

  it('O20b — a type valid in one tenant is rejected when not in THIS tenant\'s enabled set', () => {
    // The list comes from the tenant's enabled OutletTypeClientConfig, not a hardcoded set.
    const result = validateOutletUpload([makeRow({ outletType: 'WHOLESALER' })], [], VALID_PROGRAMS, VALID_CATEGORIES, ['SSS_TOT'], MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /must be one of: SSS_TOT/i.test(e))).toBe(true);
  });

  it('O20c — when the tenant has NO enabled outlet types, every typed row errors with guidance', () => {
    // The exact Deoleo situation: zero enabled OutletTypeClientConfig rows. Previously the
    // FE green-lit the rows and the backend silently rejected them (false "added").
    const result = validateOutletUpload([makeRow({ outletType: 'WHOLESALER' })], [], VALID_PROGRAMS, VALID_CATEGORIES, [], MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /no outlet types are enabled/i.test(e))).toBe(true);
  });

  // ─── Per-tenant outlet-type DISPLAY label (displayName ?? code) ───────────────
  // Bajaj's SSS type carries displayName "Retailer": the template instructs "Retailer" and the
  // upload accepts "Retailer" OR "SSS". A tenant with no displayName (label === code, the Deoleo
  // case, exercised by every other test here via the string[] form) is byte-identical to before.
  describe('O20d — outlet-type display label (code OR label accepted)', () => {
    const BAJAJ_TYPES = [
      { code: 'SSS',        label: 'Retailer' },
      { code: 'WHOLESALER', label: 'WHOLESALER' }, // no displayName ⇒ label === code
    ];

    it('accepts the display LABEL ("Retailer") as the Outlet Type', () => {
      const result = validateOutletUpload([makeRow({ outletType: 'Retailer' })], [], VALID_PROGRAMS, VALID_CATEGORIES, BAJAJ_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(result.rows[0].status).toBe('OK');
    });

    it('accepts the display label case-insensitively ("retailer")', () => {
      const result = validateOutletUpload([makeRow({ outletType: 'retailer' })], [], VALID_PROGRAMS, VALID_CATEGORIES, BAJAJ_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(result.rows[0].status).toBe('OK');
    });

    it('STILL accepts the stored CODE ("SSS") alongside the label', () => {
      const result = validateOutletUpload([makeRow({ outletType: 'SSS' })], [], VALID_PROGRAMS, VALID_CATEGORIES, BAJAJ_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(result.rows[0].status).toBe('OK');
    });

    it('rejects a value that is neither a code nor a label, listing the LABELS in the hint', () => {
      const result = validateOutletUpload([makeRow({ outletType: 'KIRANA' })], [], VALID_PROGRAMS, VALID_CATEGORIES, BAJAJ_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(result.rows[0].status).toBe('ERROR');
      expect(result.rows[0].errors.some(e => /must be one of: Retailer, WHOLESALER/.test(e))).toBe(true);
    });

    it('the template Outlet Type column reference + examples show the LABEL', () => {
      const { exampleRows, dosAndDonts } = getOutletAdditionTemplateData(VALID_PROGRAMS, VALID_CATEGORIES, BAJAJ_TYPES, LEAF_ROLE_CODE);
      const ref = dosAndDonts.find(r => r[0] === 'Outlet Type')?.[1] ?? '';
      expect(ref).toContain('Retailer');
      expect(ref).not.toMatch(/\bSSS\b/); // the code is not shown when a label exists
      // First example row's Outlet Type cell (index 4) uses the label.
      expect(exampleRows[0][4]).toBe('Retailer');
    });

    it('with no displayName (string[] form) the label === code — byte-identical to before', () => {
      const viaStrings = validateOutletUpload([makeRow({ outletType: 'SSS' })], [], VALID_PROGRAMS, VALID_CATEGORIES, ['SSS', 'WHOLESALER'], MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      const viaObjects = validateOutletUpload([makeRow({ outletType: 'SSS' })], [], VALID_PROGRAMS, VALID_CATEGORIES, [{ code: 'SSS', label: 'SSS' }, { code: 'WHOLESALER', label: 'WHOLESALER' }], MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(viaStrings.rows[0].status).toBe('OK');
      expect(viaObjects.rows[0].status).toBe('OK');
    });
  });

  // ─── Global `name` accepted as an upload alias (export→re-upload round-trip) ───
  // The "Download Outlet Master" export emits `displayName ?? name`. For a type where name ≠ code
  // and no displayName is set (e.g. SUB_STOCKIST / "Sub-Stockist"), the exported value is the
  // global `name` — which the upload must accept back so the round-trip closes. Accepted set is now
  // { code, name, displayName }; display is unchanged (still label = displayName ?? code).
  describe('O20e — outlet-type global name accepted as an upload alias', () => {
    // SUB_STOCKIST: name ≠ code, NO displayName ⇒ label === code ("SUB_STOCKIST"); export emits "Sub-Stockist".
    // SSS:          name ≠ code, displayName "Retailer" ⇒ export emits "Retailer".
    const TYPES: OutletTypeOption[] = [
      { code: 'SUB_STOCKIST', label: 'SUB_STOCKIST', name: 'Sub-Stockist' },
      { code: 'SSS',          label: 'Retailer',     name: 'Super Stockist' },
    ];

    it('accepts the global NAME ("Sub-Stockist") for a non-renamed type (label === code)', () => {
      const result = validateOutletUpload([makeRow({ outletType: 'Sub-Stockist' })], [], VALID_PROGRAMS, VALID_CATEGORIES, TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(result.rows[0].status).toBe('OK');
    });

    it('accepts the global name case-insensitively / trimmed ("  sub-stockist  ")', () => {
      const result = validateOutletUpload([makeRow({ outletType: '  sub-stockist  ' })], [], VALID_PROGRAMS, VALID_CATEGORIES, TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(result.rows[0].status).toBe('OK');
    });

    it('STILL accepts the code ("SUB_STOCKIST") and the displayName ("Retailer")', () => {
      const byCode  = validateOutletUpload([makeRow({ outletType: 'SUB_STOCKIST' })], [], VALID_PROGRAMS, VALID_CATEGORIES, TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      const byLabel = validateOutletUpload([makeRow({ outletType: 'Retailer' })],      [], VALID_PROGRAMS, VALID_CATEGORIES, TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(byCode.rows[0].status).toBe('OK');
      expect(byLabel.rows[0].status).toBe('OK');
    });

    it('for a RENAMED type the export value (displayName "Retailer") and the global name both pass', () => {
      const byExport = validateOutletUpload([makeRow({ outletType: 'Retailer' })],       [], VALID_PROGRAMS, VALID_CATEGORIES, TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      const byName   = validateOutletUpload([makeRow({ outletType: 'Super Stockist' })], [], VALID_PROGRAMS, VALID_CATEGORIES, TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(byExport.rows[0].status).toBe('OK');
      expect(byName.rows[0].status).toBe('OK');
    });

    it('still REJECTS a truly unknown value (not code, name, or displayName)', () => {
      const result = validateOutletUpload([makeRow({ outletType: 'KIRANA' })], [], VALID_PROGRAMS, VALID_CATEGORIES, TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(result.rows[0].status).toBe('ERROR');
      // Hint still lists only the LABELS — name is accepted but not advertised.
      expect(result.rows[0].errors.some(e => /must be one of: SUB_STOCKIST, Retailer/.test(e))).toBe(true);
    });

    it('a bare-string option carries no name — strict superset, legacy callers unchanged', () => {
      // No `name` present ⇒ the only accepted values are the code (=== label). "Sub-Stockist" is NOT accepted.
      const ok  = validateOutletUpload([makeRow({ outletType: 'SUB_STOCKIST' })], [], VALID_PROGRAMS, VALID_CATEGORIES, ['SUB_STOCKIST'], MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      const bad = validateOutletUpload([makeRow({ outletType: 'Sub-Stockist' })], [], VALID_PROGRAMS, VALID_CATEGORIES, ['SUB_STOCKIST'], MOCK_EMPLOYEES, LEAF_ROLE_CODE);
      expect(ok.rows[0].status).toBe('OK');
      expect(bad.rows[0].status).toBe('ERROR');
    });
  });

  it('O21 — program name not in configured list is an error', () => {
    const result = validateOutletUpload([makeRow({ programName: 'Unknown Programme' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /program name/i.test(e))).toBe(true);
  });

  it('O22 — sub-program not in configured list is an error', () => {
    const result = validateOutletUpload([makeRow({ programCategory: 'Unknown Cat' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /sub-program/i.test(e))).toBe(true);
  });

  it('O22b — blank sub-program is VALID (Sub-Program is OPTIONAL, owner 2026-07-03)', () => {
    const result = validateOutletUpload([makeRow({ programCategory: '' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].errors.some(e => /sub-program/i.test(e))).toBe(false);
  });

  it('O23 — metro value not Yes/No is an error', () => {
    const result = validateOutletUpload([makeRow({ metro: 'Maybe' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /metro/i.test(e))).toBe(true);
  });

  it('O24 — missing XSR ID is an error for new outlets', () => {
    const result = validateOutletUpload([makeRow({ xsrId: '' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /xsr id/i.test(e))).toBe(true);
  });

  it('O25 — XSR ID not found in employee hierarchy is an error', () => {
    const result = validateOutletUpload([makeRow({ xsrId: 'GHOST-99' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /not found/i.test(e))).toBe(true);
  });

  it('O26 — XSR ID exists but is NOT a leaf-level role is an error', () => {
    const result = validateOutletUpload([makeRow({ xsrId: 'NSM-01' })], [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /leaf|XSR/i.test(e))).toBe(true);
  });
});

// ─── O31–O35: Re-KYC flag upload validation ──────────────────────────────────

describe('re-KYC flag upload validation', () => {
  function makeReKYCRow(overrides: Partial<ReKYCFlagRow> = {}): ReKYCFlagRow {
    return {
      rowNum:          2,
      outletId:        'OUT-2026-K01',
      outletName:      '',
      ownerName:       'Yes',
      mobileNumber:    '',
      gstNumber:       '',
      panNumber:       '',
      streetAddress:   '',
      city:            '',
      pincode:         '',
      state:           '',
      bankName:          '',
      accountHolderName: '',
      accountNumber:     '',
      ifscCode:          '',
      upiId:             '',
      gstCertificate:    '',
      ownerPhoto:        '',
      addressProof:      '',
      storeBoardPhoto:   '',
      cancelledCheque: '',
      selfDeclaration: '',
      remarks:         'Owner name changed',
      ...overrides,
    };
  }

  it('O31 — row with at least one "Yes" field is accepted', () => {
    const result = validateReKYCFlagUpload([makeReKYCRow()], EXISTING_OUTLETS);
    expect(result.headerError).toBeNull();
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].flagCount).toBe(1);
    expect(result.canProceed).toBe(true);
  });

  it('O32 — row with no "Yes" fields is an error', () => {
    const result = validateReKYCFlagUpload([makeReKYCRow({ ownerName: '' })], EXISTING_OUTLETS);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /at least one/i.test(e))).toBe(true);
  });

  it('O33 — outlet ID not in system is an error', () => {
    const result = validateReKYCFlagUpload([makeReKYCRow({ outletId: 'GHOST-99' })], EXISTING_OUTLETS);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /not found/i.test(e))).toBe(true);
  });

  it('O34 — "yes" case-insensitive (YES, yes, Yes all count)', () => {
    const r1 = validateReKYCFlagUpload([makeReKYCRow({ ownerName: 'YES' })], EXISTING_OUTLETS);
    const r2 = validateReKYCFlagUpload([makeReKYCRow({ ownerName: 'yes' })], EXISTING_OUTLETS);
    const r3 = validateReKYCFlagUpload([makeReKYCRow({ ownerName: 'Yes' })], EXISTING_OUTLETS);
    expect(r1.rows[0].status).toBe('OK');
    expect(r2.rows[0].status).toBe('OK');
    expect(r3.rows[0].status).toBe('OK');
  });

  it('O35 — flagCount is accurate when multiple fields marked Yes', () => {
    const result = validateReKYCFlagUpload(
      [makeReKYCRow({ ownerName: 'Yes', mobileNumber: 'Yes', gstCertificate: 'Yes' })],
      EXISTING_OUTLETS,
    );
    expect(result.rows[0].flagCount).toBe(3);
  });
});

// ─── O36, O38: Utility functions ─────────────────────────────────────────────

describe('utility functions', () => {
  it('O36 — parseOutletUploadRows maps raw record keys to OutletUploadRow', () => {
    const raw = [{
      'Outlet ID': 'OUT-001', 'Outlet Name': 'Test Shop', 'Program Name': 'Trade Loyalty',
      'Program Category': 'Standard', 'Outlet Type': 'SSS', 'Beat': 'Andheri Beat',
      'Distributor ID': 'D1', 'Distributor Name': 'Dist 1', 'Metro': 'Yes',
      'City': 'Mumbai', 'State': 'Maharashtra', 'XSR ID': 'ISR-M001',
    }];
    const rows = parseOutletUploadRows(raw);
    expect(rows).toHaveLength(1);
    expect(rows[0].outletId).toBe('OUT-001');
    expect(rows[0].outletName).toBe('Test Shop');
    expect(rows[0].xsrId).toBe('ISR-M001');
    expect(rows[0].rowNum).toBe(2);
  });

  it('O37 — parseOutletUploadRows coerces NUMERIC cells (no .trim crash on a numeric Distributor ID)', () => {
    // SheetJS returns numbers for numeric cells (a Distributor ID typed as 304077).
    // Regression: a bare `.trim()` on that threw and surfaced as "Failed to read file".
    const raw = [{
      'Outlet ID': 'DAMD0604', 'Outlet Name': 'Alka Stores', 'Program Name': 'Sambandh 2.0',
      'Program Category': 'Gold', 'Outlet Type': 'SSS', 'Beat': 'TBD',
      'Distributor ID': 304077, 'Distributor Name': 'V H Marketing (304077)',
      'City': 'Ahmedabad', 'State': 'Gujarat', 'XSR ID': 'XSR-M00100',
    }] as unknown as Record<string, unknown>[];
    expect(() => parseOutletUploadRows(raw)).not.toThrow();
    const rows = parseOutletUploadRows(raw);
    expect(rows[0].distributorId).toBe('304077'); // coerced to a trimmed string
    expect(rows[0].outletId).toBe('DAMD0604');
  });

  it('O38 — isYes returns true for Yes/YES/yes, false for everything else', () => {
    expect(isYes('Yes')).toBe(true);
    expect(isYes('YES')).toBe(true);
    expect(isYes('yes')).toBe(true);
    expect(isYes('')).toBe(false);
    expect(isYes('No')).toBe(false);
    expect(isYes('no')).toBe(false);
    expect(isYes('1')).toBe(false);
  });
});

// ─── O41–O42: Re-KYC flag header validation ──────────────────────────────────

describe('re-KYC flag header validation', () => {
  it('O41 — accepts exact re-KYC flag headers', () => {
    expect(validateReKYCFlagHeaders(REKYC_FLAG_HEADERS)).toBeNull();
  });

  it('O42 — rejects missing re-KYC flag header', () => {
    const without = REKYC_FLAG_HEADERS.filter(h => h !== 'Outlet ID');
    expect(validateReKYCFlagHeaders(without)).toMatch(/Outlet ID/);
  });
});

// ─── Re-KYC template: ONE "Payment details (Bank or UPI)" column (owner 2027-01-01) ──────────────────
describe('re-KYC template — single Payment details column + old-template compatibility', () => {
  const OLD_PAYMENT = ['Bank Name', 'Account Holder Name', 'Account Number', 'IFSC Code', 'UPI ID', 'Cancelled Cheque (Document)'];
  const PAY_TEXT = ['bankName', 'accountHolderName', 'accountNumber', 'ifscCode', 'upiId'] as const;
  const OLD_HEADERS = [
    ...REKYC_FLAG_HEADERS.filter(h => h !== REKYC_PAYMENT_COLUMN),
    ...OLD_PAYMENT,
  ];

  it('the template has ONE payment column and none of the six old ones', () => {
    expect(REKYC_FLAG_HEADERS).toContain('Payment details (Bank or UPI)');
    for (const h of OLD_PAYMENT) expect(REKYC_FLAG_HEADERS as readonly string[]).not.toContain(h);
    expect(REKYC_FLAG_HEADERS).toHaveLength(17);
  });

  it('example row is ALIGNED: one cell per header, each value under its own column', () => {
    const { headers, exampleRows } = getReKYCFlagTemplateData();
    expect(exampleRows[0]).toHaveLength(headers.length);
    const at = (h: string) => exampleRows[0][headers.indexOf(h)];
    expect(at('Outlet ID')).toBe('OUT-2026-001');
    expect(at('Owner / Contact Name')).toBe('Yes');
    expect(at('Payment details (Bank or UPI)')).toBe('Yes');
    expect(at('Owner Photo (Document)')).toBe('Yes');
    expect(at('Mobile Number')).toBe('');
    expect(at('Remarks')).toMatch(/payment details/);
  });

  it('Dos & Don\'ts explain: Yes opens bank OR UPI (rep picks), new bank → new cheque, nothing on file always opens', () => {
    gifsyMock.upiEnabled = true;
    const text = getReKYCFlagTemplateData().dosAndDonts.map(r => r.join(' ')).join('\n');
    expect(text).toMatch(/Bank OR UPI/);
    expect(text).toMatch(/new cancelled cheque/);
    expect(text).toMatch(/no bank account or UPI ID on file/);
    expect(text).toMatch(/Any payout on file counts, including one that is not yet verified/);
    expect(text).toMatch(/Bank Name \/ Account Holder Name \/ Account Number/);
    expect(text).toMatch(/older template/i);
    expect(text).toMatch(/except payment details when none are on file/); // no contradiction with AUTOMATIC
    expect(text).not.toMatch(/unflagged fields retain their current values/);
  });

  it('wording follows the allowed rails: UPI OFF → "enter the bank details", never "Bank OR UPI"', () => {
    gifsyMock.upiEnabled = false;
    const text = getReKYCFlagTemplateData().dosAndDonts.map(r => r.join(' ')).join('\n');
    expect(text).toMatch(/enters the bank details \(UPI is not enabled for this programme\)/);
    expect(text).not.toMatch(/Bank OR UPI/);
    expect(generateOutletGuideHtml()).toMatch(/enters the <strong>bank details<\/strong>/);
  });

  it('in-app guide explains the payment column the same way', () => {
    gifsyMock.upiEnabled = true;
    const html = generateOutletGuideHtml();
    expect(html).toContain('Payment details (Bank or UPI)');
    expect(html).toMatch(/picks <strong>Bank<\/strong> or <strong>UPI<\/strong>/);
    expect(html).toMatch(/new cancelled cheque/);
    expect(html).toMatch(/no bank account or UPI ID on file/);
    expect(html).toMatch(/Any payout on file counts, including one that is <strong>not yet verified<\/strong>/);
    expect(html).toMatch(/Only the exact word <code>Yes<\/code>/);
  });

  it('upload result: OLD template → a visible notice; cheque-only old row → explicit "Payment details = Yes" warning (+ error report)', () => {
    const rows = parseReKYCFlagRows([
      { 'Outlet ID': 'OUT-1', 'Cancelled Cheque (Document)': 'Yes' },
      { 'Outlet ID': 'OUT-2', 'UPI ID': 'Yes' },
    ]);
    const existing = [{ outletId: 'OUT-1', kycStatus: KYCStatus.APPROVED }, { outletId: 'OUT-2', kycStatus: KYCStatus.APPROVED }];
    const res = validateReKYCFlagUpload(rows, existing, OLD_HEADERS);
    expect(res.notices).toEqual([REKYC_OLD_TEMPLATE_NOTICE]);
    expect(res.notices?.[0]).toMatch(/older template — download the new one/);
    expect(res.rows[0].warnings).toEqual([REKYC_CHEQUE_MERGED_WARNING]);
    expect(REKYC_CHEQUE_MERGED_WARNING).toMatch(/a new cancelled cheque will be required/); // matches the wizard's behaviour
    expect(res.rows[1].warnings).toBeUndefined();
    const report = buildReKYCErrorReport(res, rows);
    expect(report.rows[0]['Payment details (Bank or UPI)']).toBe('Yes');
    expect(report.rows[0].__errors).toEqual([`Warning: ${REKYC_CHEQUE_MERGED_WARNING}`]);
    // NEW template → no notice
    expect(validateReKYCFlagUpload(rows, existing, REKYC_FLAG_HEADERS).notices).toBeUndefined();
  });

  it('non-"Yes" values (Y / TRUE / 1) → a visible per-row warning, never silently ignored', () => {
    const rows = parseReKYCFlagRows([
      { 'Outlet ID': 'OUT-1', 'Mobile Number': 'Yes', 'Owner / Contact Name': 'Y', 'Payment details (Bank or UPI)': 'TRUE', 'City': '1' },
    ]);
    const res = validateReKYCFlagUpload(rows, [{ outletId: 'OUT-1', kycStatus: KYCStatus.APPROVED }], REKYC_FLAG_HEADERS);
    expect(res.rows[0].status).toBe('OK');
    const w = res.rows[0].warnings ?? [];
    expect(w).toEqual(expect.arrayContaining([
      '"Owner / Contact Name" has "Y" — only "Yes" flags a field, so it was ignored',
      '"Payment details (Bank or UPI)" has "TRUE" — only "Yes" flags a field, so it was ignored',
      '"City" has "1" — only "Yes" flags a field, so it was ignored',
    ]));
    expect(w).toHaveLength(3);
  });

  it('headers: NEW file passes; OLD file (six payment columns, no new one) still passes; neither → missing Payment column', () => {
    expect(validateReKYCFlagHeaders(REKYC_FLAG_HEADERS)).toBeNull();
    expect(validateReKYCFlagHeaders(OLD_HEADERS)).toBeNull();
    const neither = REKYC_FLAG_HEADERS.filter(h => h !== REKYC_PAYMENT_COLUMN);
    expect(validateReKYCFlagHeaders(neither)).toMatch(/Payment details \(Bank or UPI\)/);
  });

  it('parser: NEW column "Yes" → the five payout text flags (cheque not flagged itself)', () => {
    const [r] = parseReKYCFlagRows([{ 'Outlet ID': 'OUT-1', 'Payment details (Bank or UPI)': 'yes' }]);
    for (const k of PAY_TEXT) expect(r[k]).toBe('Yes');
    expect(r.cancelledCheque).toBe('');
    expect(r.mobileNumber).toBe('');
  });

  it('parser: OLD columns read cell-for-cell (UPI ID only → only upiId)', () => {
    const [r] = parseReKYCFlagRows([{ 'Outlet ID': 'OUT-1', 'UPI ID': 'Yes', 'Cancelled Cheque (Document)': 'Yes' }]);
    expect(r.upiId).toBe('Yes');
    expect(r.cancelledCheque).toBe('Yes');
    expect(r.bankName).toBe('');
  });

  it('parser: BOTH present → OR', () => {
    const [r] = parseReKYCFlagRows([{ 'Outlet ID': 'OUT-1', 'Payment details (Bank or UPI)': 'Yes', 'Bank Name': '', 'Cancelled Cheque (Document)': 'Yes' }]);
    for (const k of PAY_TEXT) expect(r[k]).toBe('Yes');
    expect(r.cancelledCheque).toBe('Yes');
    const [r2] = parseReKYCFlagRows([{ 'Outlet ID': 'OUT-1', 'Payment details (Bank or UPI)': '', 'IFSC Code': 'Yes' }]);
    expect(r2.ifscCode).toBe('Yes');
    expect(r2.bankName).toBe('');
  });

  it('a row whose ONLY flag is the Payment column counts as flagged (not "at least one field" error)', () => {
    const rows = parseReKYCFlagRows([{ 'Outlet ID': 'OUT-1', 'Payment details (Bank or UPI)': 'Yes' }]);
    const res = validateReKYCFlagUpload(rows, [{ outletId: 'OUT-1', kycStatus: KYCStatus.APPROVED }]);
    expect(res.rows[0].status).toBe('OK');
    expect(reKycPaymentCell(rows[0])).toBe('Yes');
    expect(reKycPaymentCell(parseReKYCFlagRows([{ 'Outlet ID': 'OUT-1', 'Mobile Number': 'Yes' }])[0])).toBe('');
  });
});

// ─── O43–O45: Outlet deactivation — header validation ────────────────────────

describe('outlet deactivation header validation', () => {
  it('O43 — accepts exact deactivate header', () => {
    expect(validateDeactivateHeaders(DEACTIVATE_HEADERS)).toBeNull();
  });

  it('O44 — rejects empty headers', () => {
    expect(validateDeactivateHeaders([])).toMatch(/Outlet ID/);
  });

  it('O45 — rejects wrong header name', () => {
    expect(validateDeactivateHeaders(['outlet_id'])).toMatch(/Outlet ID/);
  });
});

// ─── O46–O53: Outlet deactivation — row validation ───────────────────────────

const ACTIVE_OUTLETS = [
  { outletId: 'OUT-001', isActive: true  },
  { outletId: 'OUT-002', isActive: true  },
  { outletId: 'OUT-003', isActive: false },
];

describe('outlet deactivation upload validation', () => {
  it('O46 — valid deactivation of an active outlet', () => {
    const rows   = parseDeactivateRows([{ 'Outlet ID': 'OUT-001' }]);
    const result = validateDeactivateUpload(rows, ACTIVE_OUTLETS);
    expect(result.headerError).toBeNull();
    expect(result.hasErrors).toBe(false);
    expect(result.canProceed).toBe(true);
    expect(result.rows[0].status).toBe('OK');
    expect(result.summary.deactivates).toBe(1);
    expect(result.summary.errors).toBe(0);
  });

  it('O47 — outlet ID not found in system is an error', () => {
    const rows   = parseDeactivateRows([{ 'Outlet ID': 'OUT-999' }]);
    const result = validateDeactivateUpload(rows, ACTIVE_OUTLETS);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors[0]).toMatch(/not found/i);
    expect(result.canProceed).toBe(false);
  });

  it('O48 — outlet that is already inactive is an error', () => {
    const rows   = parseDeactivateRows([{ 'Outlet ID': 'OUT-003' }]);
    const result = validateDeactivateUpload(rows, ACTIVE_OUTLETS);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors[0]).toMatch(/already inactive/i);
  });

  it('O49 — duplicate outlet ID within the upload is an error', () => {
    const rows = parseDeactivateRows([
      { 'Outlet ID': 'OUT-001' },
      { 'Outlet ID': 'OUT-001' },
    ]);
    const result = validateDeactivateUpload(rows, ACTIVE_OUTLETS);
    expect(result.rows[1].status).toBe('ERROR');
    expect(result.rows[1].errors[0]).toMatch(/duplicate/i);
  });

  it('O50 — outlet ID with spaces/special characters is accepted (no format restriction)', () => {
    // owner 2026-06-26: any characters allowed; deactivation matches an existing
    // outlet code exactly, so a special-char ID that exists + is active deactivates.
    const outlets = [{ outletId: 'OUT 001 !!/&', isActive: true }];
    const rows    = parseDeactivateRows([{ 'Outlet ID': 'OUT 001 !!/&' }]);
    const result  = validateDeactivateUpload(rows, outlets);
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].errors).toHaveLength(0);
    expect(result.summary.deactivates).toBe(1);
  });

  it('O51 — blank rows are silently skipped', () => {
    const rows = parseDeactivateRows([
      { 'Outlet ID': '' },
      { 'Outlet ID': 'OUT-001' },
    ]);
    const result = validateDeactivateUpload(rows, ACTIVE_OUTLETS);
    expect(result.rows).toHaveLength(1);
    expect(result.summary.total).toBe(1);
  });

  it('O52 — multiple valid outlets all deactivated together', () => {
    const rows = parseDeactivateRows([
      { 'Outlet ID': 'OUT-001' },
      { 'Outlet ID': 'OUT-002' },
    ]);
    const result = validateDeactivateUpload(rows, ACTIVE_OUTLETS);
    expect(result.hasErrors).toBe(false);
    expect(result.summary.deactivates).toBe(2);
    expect(result.canProceed).toBe(true);
  });

  it('O53 — parseDeactivateRows assigns correct rowNum starting from 2', () => {
    const rows = parseDeactivateRows([
      { 'Outlet ID': 'OUT-001' },
      { 'Outlet ID': 'OUT-002' },
    ]);
    expect(rows[0].rowNum).toBe(2);
    expect(rows[1].rowNum).toBe(3);
    expect(rows[0].outletId).toBe('OUT-001');
  });
});

// ─── O60–O69: Outlet park / un-park upload validation ────────────────────────
// Same single-column upload as deactivation (reuses parseDeactivateRows). Park
// requires the outlet to exist + not already be PARKED; un-park requires the outlet
// to exist + currently be PARKED. Duplicates in-file are rejected for both.

const PARK_OUTLETS = [
  { outletId: 'OUT-PEND-1', kycStatus: 'NOT_STARTED' },
  { outletId: 'OUT-PEND-2', kycStatus: 'NOT_STARTED' },
  { outletId: 'OUT-PARKED-1', kycStatus: 'PARKED' },
  { outletId: 'OUT-APPROVED-1', kycStatus: 'APPROVED' },
];

describe('outlet park upload validation', () => {
  it('O60 — a KYC-pending outlet parks OK', () => {
    const rows   = parseDeactivateRows([{ 'Outlet ID': 'OUT-PEND-1' }]);
    const result = validateParkUpload(rows, PARK_OUTLETS);
    expect(result.headerError).toBeNull();
    expect(result.hasErrors).toBe(false);
    expect(result.canProceed).toBe(true);
    expect(result.rows[0].status).toBe('OK');
    expect(result.summary.parked).toBe(1);
    expect(result.summary.errors).toBe(0);
  });

  it('O61 — an outlet ID not in the system is an error', () => {
    const rows   = parseDeactivateRows([{ 'Outlet ID': 'OUT-GHOST' }]);
    const result = validateParkUpload(rows, PARK_OUTLETS);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors[0]).toMatch(/not found/i);
    expect(result.canProceed).toBe(false);
  });

  it('O62 — an already-parked outlet is an error', () => {
    const rows   = parseDeactivateRows([{ 'Outlet ID': 'OUT-PARKED-1' }]);
    const result = validateParkUpload(rows, PARK_OUTLETS);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors[0]).toMatch(/already parked/i);
  });

  it('O63 — a non-KYC-pending (approved) outlet is allowed through the FE (backend reports notFound)', () => {
    // The KYC-pending predicate is enforced server-side, so the FE does not block
    // an approved outlet — it lets the backend decide + surface it via notFound.
    const rows   = parseDeactivateRows([{ 'Outlet ID': 'OUT-APPROVED-1' }]);
    const result = validateParkUpload(rows, PARK_OUTLETS);
    expect(result.rows[0].status).toBe('OK');
  });

  it('O64 — a duplicate outlet ID within the upload is an error', () => {
    const rows = parseDeactivateRows([
      { 'Outlet ID': 'OUT-PEND-1' },
      { 'Outlet ID': 'OUT-PEND-1' },
    ]);
    const result = validateParkUpload(rows, PARK_OUTLETS);
    expect(result.rows[1].status).toBe('ERROR');
    expect(result.rows[1].errors[0]).toMatch(/duplicate/i);
  });

  it('O65 — the park template is a single Outlet ID column', () => {
    const { headers } = getParkTemplateData();
    expect(headers).toEqual(['Outlet ID']);
  });
});

describe('outlet un-park upload validation', () => {
  it('O66 — a currently-parked outlet un-parks OK', () => {
    const rows   = parseDeactivateRows([{ 'Outlet ID': 'OUT-PARKED-1' }]);
    const result = validateUnparkUpload(rows, PARK_OUTLETS);
    expect(result.hasErrors).toBe(false);
    expect(result.canProceed).toBe(true);
    expect(result.rows[0].status).toBe('OK');
    expect(result.summary.unparked).toBe(1);
  });

  it('O67 — an outlet that is not parked is an error', () => {
    const rows   = parseDeactivateRows([{ 'Outlet ID': 'OUT-PEND-1' }]);
    const result = validateUnparkUpload(rows, PARK_OUTLETS);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors[0]).toMatch(/not currently parked/i);
  });

  it('O68 — an outlet ID not in the system is an error', () => {
    const rows   = parseDeactivateRows([{ 'Outlet ID': 'OUT-GHOST' }]);
    const result = validateUnparkUpload(rows, PARK_OUTLETS);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors[0]).toMatch(/not found/i);
  });

  it('O69 — the un-park template is a single Outlet ID column', () => {
    const { headers } = getUnparkTemplateData();
    expect(headers).toEqual(['Outlet ID']);
  });
});

// ─── O54: outlet addition accepts any characters in the outlet ID ─────────────

describe('outlet master — outlet ID accepts any characters (owner 2026-06-26)', () => {
  it('O54 — outlet ID with underscores / slashes / spaces / special chars is accepted', () => {
    const result = validateOutletUpload(
      [makeRow({ outletId: 'OUT_2026/001 &A.#' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].errors.some(e => /alphanumeric|invalid character/i.test(e))).toBe(false);
  });

  it('O54b — a duplicate special-char outlet ID within the file is still rejected', () => {
    const result = validateOutletUpload(
      [makeRow({ outletId: 'OUT/01 &' }), makeRow({ rowNum: 3, outletId: 'OUT/01 &' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[1].status).toBe('ERROR');
    expect(result.rows[1].errors.some(e => /duplicate/i.test(e))).toBe(true);
  });
});

// ─── O57: H3 fix — re-KYC rejects NOT_STARTED outlet ────────────────────────

describe('re-KYC flag — rejects outlet with kycStatus=NOT_STARTED (H3 fix)', () => {
  it('O57 — outlet with kycStatus=NOT_STARTED is rejected (no prior KYC data)', () => {
    const row: ReKYCFlagRow = {
      rowNum: 2, outletId: 'OUT-NOT-STARTED',
      outletName:      '',
      ownerName:       'Yes', mobileNumber: '', gstNumber: '', panNumber: '',
      streetAddress:   '', city: '', pincode: '', state: '', bankName: '',
      accountHolderName: '',
      accountNumber:   '', ifscCode: '', upiId: '', gstCertificate: '',
      ownerPhoto:      '', addressProof: '', storeBoardPhoto: '',
      cancelledCheque: '', selfDeclaration: '', remarks: '',
    };
    const result = validateReKYCFlagUpload([row], EXISTING_OUTLETS);
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /not started|no kyc|pending/i.test(e))).toBe(true);
  });
});

// ─── O70–O78: Outlet master — UPDATE and REACTIVATE (upsert) ─────────────────

describe('outlet master — UPDATE existing active outlet', () => {
  it('O70 — existing active outlet ID → action UPDATE, status OK', () => {
    const result = validateOutletUpload(
      [makeRow({ outletId: 'OUT-ACTIVE-01', xsrId: 'ISR-M001' })],
      OUTLET_UPLOAD_EXISTING, VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].action).toBe('UPDATE');
  });

  it('O71 — existing inactive outlet ID → action REACTIVATE, status OK', () => {
    const result = validateOutletUpload(
      [makeRow({ outletId: 'OUT-INACTIVE-01', xsrId: 'ISR-M001' })],
      OUTLET_UPLOAD_EXISTING, VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].action).toBe('REACTIVATE');
  });

  it('O72 — UPDATE with blank XSR ID → OK (XSR change not required for updates)', () => {
    const result = validateOutletUpload(
      [makeRow({ outletId: 'OUT-ACTIVE-01', xsrId: '', outletName: '' })],
      OUTLET_UPLOAD_EXISTING, VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].action).toBe('UPDATE');
  });

  it('O73 — UPDATE with valid leaf XSR ID → OK (re-tag via outlet master)', () => {
    const result = validateOutletUpload(
      [makeRow({ outletId: 'OUT-ACTIVE-01', xsrId: 'ISR-M001', outletName: '' })],
      OUTLET_UPLOAD_EXISTING, VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].action).toBe('UPDATE');
  });

  it('O74 — UPDATE with XSR ID not in hierarchy → ERROR', () => {
    const result = validateOutletUpload(
      [makeRow({ outletId: 'OUT-ACTIVE-01', xsrId: 'GHOST-99', outletName: '' })],
      OUTLET_UPLOAD_EXISTING, VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /not found/i.test(e))).toBe(true);
  });

  it('O75 — UPDATE with non-leaf XSR ID → ERROR', () => {
    const result = validateOutletUpload(
      [makeRow({ outletId: 'OUT-ACTIVE-01', xsrId: 'NSM-01', outletName: '' })],
      OUTLET_UPLOAD_EXISTING, VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /leaf|XSR/i.test(e))).toBe(true);
  });

  it('O76 — UPDATE with outlet name provided → silently ignored (no error, action stays UPDATE)', () => {
    const result = validateOutletUpload(
      [makeRow({ outletId: 'OUT-ACTIVE-01', outletName: 'New Name Attempt', xsrId: 'ISR-M001' })],
      OUTLET_UPLOAD_EXISTING, VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].action).toBe('UPDATE');
    expect(result.rows[0].errors).toHaveLength(0);
  });

  it('O77 — UPDATE with only outlet ID (all other fields blank) → ERROR: at least one field required', () => {
    const result = validateOutletUpload(
      [{
        rowNum: 2, outletId: 'OUT-ACTIVE-01', outletName: '',
        programName: '', programCategory: '', outletType: '',
        beat: '', distributorId: '', distributorName: '',
        metro: '', city: '', state: '', zone: '', xsrId: '', payoutMethod: '', parentId: '',
      }],
      OUTLET_UPLOAD_EXISTING, VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /at least one/i.test(e))).toBe(true);
  });

  it('O78 — REACTIVATE with only outlet ID (all other fields blank) → OK (reactivation is the action)', () => {
    const result = validateOutletUpload(
      [{
        rowNum: 2, outletId: 'OUT-INACTIVE-01', outletName: '',
        programName: '', programCategory: '', outletType: '',
        beat: '', distributorId: '', distributorName: '',
        metro: '', city: '', state: '', zone: '', xsrId: '', payoutMethod: '', parentId: '',
      }],
      OUTLET_UPLOAD_EXISTING, VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].action).toBe('REACTIVATE');
  });
});

// ─── O79: Summary counts ──────────────────────────────────────────────────────

describe('outlet master — summary counts creates, updates, reactivates', () => {
  it('O79 — mixed upload: summary correctly counts each action type', () => {
    const rows = [
      makeRow({ outletId: 'OUT-NEW-1',     rowNum: 2 }),                               // CREATE
      makeRow({ outletId: 'OUT-ACTIVE-01', rowNum: 3, outletName: '' }),                // UPDATE
      makeRow({ outletId: 'OUT-INACTIVE-01', rowNum: 4, outletName: '' }),              // REACTIVATE
      makeRow({ outletId: 'OUT-NEW-2',     rowNum: 5 }),                               // CREATE
    ];
    const result = validateOutletUpload(rows, OUTLET_UPLOAD_EXISTING, VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE);
    expect(result.summary.creates).toBe(2);
    expect(result.summary.updates).toBe(1);
    expect(result.summary.reactivates).toBe(1);
    expect(result.summary.errors).toBe(0);
    expect(result.summary.total).toBe(4);
    expect(result.canProceed).toBe(true);
  });
});

// ─── O80–O81: Re-KYC — Outlet Name as flaggable field ────────────────────────

describe('re-KYC flag — Outlet Name as a flaggable field', () => {
  it('O80 — "Outlet Name" is present in REKYC_FIELD_KEYS and REKYC_FLAG_HEADERS', () => {
    expect(REKYC_FIELD_KEYS).toContain('Outlet Name');
    expect(REKYC_FLAG_HEADERS).toContain('Outlet Name');
  });

  it('O81 — row with only outletName flagged Yes → flagCount 1, status OK', () => {
    const row: ReKYCFlagRow = {
      rowNum:          2,
      outletId:        'OUT-2026-K01',
      outletName:      'Yes',
      ownerName:       '',
      mobileNumber:    '',
      gstNumber:       '',
      panNumber:       '',
      streetAddress:   '',
      city:            '',
      pincode:         '',
      state:           '',
      bankName:          '',
      accountHolderName: '',
      accountNumber:     '',
      ifscCode:          '',
      upiId:             '',
      gstCertificate:    '',
      ownerPhoto:        '',
      addressProof:      '',
      storeBoardPhoto:   '',
      cancelledCheque: '',
      selfDeclaration: '',
      remarks:         'Name correction needed',
    };
    const result = validateReKYCFlagUpload([row], EXISTING_OUTLETS);
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].flagCount).toBe(1);
  });
});

// ─── O82–O87: Zone column in outlet addition template ─────────────────────────
// TDD: Zone must be present in OUTLET_UPLOAD_HEADERS, parsed by parseOutletUploadRows,
//       carried through to the template helper, and treated as optional (blank is OK).

describe('O82–O87 — Zone column in outlet addition template', () => {
  it('O82 — OUTLET_UPLOAD_HEADERS contains "Zone"', () => {
    expect(OUTLET_UPLOAD_HEADERS).toContain('Zone');
  });

  it('O83 — "Zone" column appears after "State" in OUTLET_UPLOAD_HEADERS', () => {
    const headers = [...OUTLET_UPLOAD_HEADERS];
    const stateIdx = headers.indexOf('State');
    const zoneIdx  = headers.indexOf('Zone');
    expect(zoneIdx).toBeGreaterThan(stateIdx);
  });

  it('O84 — validateOutletUploadHeaders accepts headers that include Zone', () => {
    expect(validateOutletUploadHeaders(OUTLET_UPLOAD_HEADERS)).toBeNull();
  });

  it('O85 — parseOutletUploadRows reads Zone column into row.zone', () => {
    const raw = [{
      'Outlet ID': 'OUT-001', 'Outlet Name': 'Test Shop', 'Program Name': 'Trade Loyalty',
      'Program Category': 'Standard', 'Outlet Type': 'SSS', 'Beat': 'Andheri Beat',
      'Distributor ID': 'D1', 'Distributor Name': 'Dist 1', 'Metro': 'Yes',
      'City': 'Mumbai', 'State': 'Maharashtra', 'Zone': 'West Zone', 'XSR ID': 'ISR-M001',
    }];
    const rows = parseOutletUploadRows(raw);
    expect(rows[0].zone).toBe('West Zone');
  });

  it('O86 — parseOutletUploadRows sets zone to empty string when column is absent', () => {
    const raw = [{
      'Outlet ID': 'OUT-001', 'Outlet Name': 'Test Shop', 'Program Name': 'Trade Loyalty',
      'Program Category': 'Standard', 'Outlet Type': 'SSS', 'Beat': 'Andheri Beat',
      'Distributor ID': 'D1', 'Distributor Name': 'Dist 1', 'Metro': 'Yes',
      'City': 'Mumbai', 'State': 'Maharashtra', 'XSR ID': 'ISR-M001',
      // No 'Zone' key at all
    }];
    const rows = parseOutletUploadRows(raw);
    expect(rows[0].zone).toBe('');
  });

  it('O87 — getOutletAdditionTemplateData headers include "Zone"', () => {
    const { headers } = getOutletAdditionTemplateData(
      ['Trade Loyalty'],
      ['Standard'],
      ['RETAILER', 'WHOLESALER'],
      'XSR',
    );
    expect(headers).toContain('Zone');
  });

  it('O88 — template Outlet Type guidance + examples use the tenant\'s enabled types (not a hardcoded list)', () => {
    const { exampleRows, dosAndDonts } = getOutletAdditionTemplateData(
      ['Trade Loyalty'], ['Standard'], ['RETAILER', 'WHOLESALER'], 'XSR',
    );
    // example Outlet Type cell (index 4) is a real enabled code
    expect(exampleRows[0][4]).toBe('RETAILER');
    const typeRef = dosAndDonts.find(r => r[0] === 'Outlet Type')?.[1] ?? '';
    expect(typeRef).toContain('RETAILER');
    expect(typeRef).not.toContain('SSS');
  });

  it('O89 — template tells the admin to enable types when the tenant has none', () => {
    const { dosAndDonts } = getOutletAdditionTemplateData(['Trade Loyalty'], ['Standard'], [], 'XSR');
    const typeRef = dosAndDonts.find(r => r[0] === 'Outlet Type')?.[1] ?? '';
    expect(typeRef).toMatch(/no outlet types are enabled/i);
  });

  it('O88 — a row with blank Zone still passes validation (Zone is optional)', () => {
    const EXISTING: { outletId: string; isActive: boolean }[] = [];
    const row = {
      rowNum: 2, outletId: 'OUT-999', outletName: 'Blank Zone Shop',
      programName: 'Trade Loyalty', programCategory: 'Standard',
      outletType: 'SSS', beat: 'Test Beat', distributorId: '', distributorName: '',
      metro: 'Yes', city: 'Mumbai', state: 'Maharashtra',
      zone: '',   // intentionally blank
      xsrId: 'ISR-M001', payoutMethod: '', parentId: '',
    };
    const result = validateOutletUpload(
      [row], EXISTING, ['Trade Loyalty'], ['Standard'], VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
  });

  // O82: a tenant-configured program/category value cannot inject a live spreadsheet
  // formula into the downloaded template (formula-injection guard via cellSafe).
  it('O82: sanitises a formula-injecting program/category value in the template', () => {
    const { exampleRows } = getOutletAdditionTemplateData(
      ['=cmd|\'/c calc\'!A1'], ['@SUM(A1)'], VALID_OUTLET_TYPES, LEAF_ROLE_CODE,
    );
    // Program column (idx 2) and Category column (idx 3) are apostrophe-prefixed.
    expect(exampleRows[0][2]).toBe('\'=cmd|\'/c calc\'!A1');
    expect(exampleRows[0][3]).toBe('\'@SUM(A1)');
    // A benign value is left untouched.
    const { exampleRows: clean } = getOutletAdditionTemplateData(
      ['Trade Loyalty'], ['Premium'], VALID_OUTLET_TYPES, LEAF_ROLE_CODE,
    );
    expect(clean[0][2]).toBe('Trade Loyalty');
    expect(clean[0][3]).toBe('Premium');
  });
});

// ─── O90–O97: Parent ID column in outlet addition (owner-group linking) ────────
// Parent ID carries the parent's partnerCode (e.g. "CPP01"). It is the ONLY sanctioned
// way to form the parent-child owner-group link at upload time. Grouping is opt-in, so the
// column is OPTIONAL and a blank cell must yield '' (backend treats '' as a no-op).

describe('O90–O97 — Parent ID column in outlet addition', () => {
  it('O90 — OUTLET_UPLOAD_HEADERS contains "Parent ID"', () => {
    expect(OUTLET_UPLOAD_HEADERS).toContain('Parent ID');
  });

  it('O91 — "Parent ID" is the last (15th) column', () => {
    const headers = [...OUTLET_UPLOAD_HEADERS];
    expect(headers[headers.length - 1]).toBe('Parent ID');
    expect(headers).toHaveLength(15);
  });

  it('O92 — validateOutletUploadHeaders accepts headers WITHOUT Parent ID (optional column)', () => {
    const without = OUTLET_UPLOAD_HEADERS.filter(h => h !== 'Parent ID');
    expect(validateOutletUploadHeaders(without)).toBeNull();
  });

  it('O93 — parseOutletUploadRows reads a filled Parent ID cell into row.parentId', () => {
    const raw = [{
      'Outlet ID': 'OUT-001', 'Outlet Name': 'Test Shop', 'Program Name': 'Trade Loyalty',
      'Program Category': 'Standard', 'Outlet Type': 'SSS', 'Beat': 'Andheri Beat',
      'Distributor ID': 'D1', 'Distributor Name': 'Dist 1', 'Metro': 'Yes',
      'City': 'Mumbai', 'State': 'Maharashtra', 'Zone': 'West Zone', 'XSR ID': 'ISR-M001',
      'Payout Method': 'BANK', 'Parent ID': 'CPP01',
    }];
    const rows = parseOutletUploadRows(raw);
    expect(rows[0].parentId).toBe('CPP01');
  });

  it('O94 — parseOutletUploadRows emits parentId = "" for a BLANK Parent ID cell (no-op intent)', () => {
    const raw = [{
      'Outlet ID': 'OUT-001', 'Outlet Name': 'Test Shop', 'Program Name': 'Trade Loyalty',
      'Program Category': 'Standard', 'Outlet Type': 'SSS', 'City': 'Mumbai',
      'State': 'Maharashtra', 'XSR ID': 'ISR-M001', 'Parent ID': '',
    }];
    const rows = parseOutletUploadRows(raw);
    // Key must be present (never dropped) and equal to '' so the backend treats it as a no-op.
    expect(rows[0]).toHaveProperty('parentId');
    expect(rows[0].parentId).toBe('');
  });

  it('O95 — parseOutletUploadRows emits parentId = "" when the Parent ID column is ABSENT', () => {
    const raw = [{
      'Outlet ID': 'OUT-001', 'Outlet Name': 'Test Shop', 'Program Name': 'Trade Loyalty',
      'Program Category': 'Standard', 'Outlet Type': 'SSS', 'City': 'Mumbai',
      'State': 'Maharashtra', 'XSR ID': 'ISR-M001',
      // No 'Parent ID' key at all
    }];
    const rows = parseOutletUploadRows(raw);
    expect(rows[0].parentId).toBe('');
  });

  it('O96 — getOutletAdditionTemplateData headers include "Parent ID" + a column-reference line', () => {
    const { headers, dosAndDonts } = getOutletAdditionTemplateData(
      ['Trade Loyalty'], ['Standard'], ['RETAILER', 'WHOLESALER'], 'XSR',
    );
    expect(headers).toContain('Parent ID');
    const ref = dosAndDonts.find(r => r[0] === 'Parent ID')?.[1] ?? '';
    expect(ref).toMatch(/owner group/i);
    expect(ref).toMatch(/optional/i);
  });

  it('O97 — a row with a blank Parent ID still passes validation (grouping is optional)', () => {
    const result = validateOutletUpload(
      [makeRow({ outletId: 'OUT-PID-1', parentId: '' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
  });
});

// ─── O100–O106: "Program Category" → "Sub-Program" rename (label + backward-compat) ──
// Only the user-facing column label changed; the field is still `programCategory`, and files
// carrying the OLD 'Program Category' header must keep working.

describe('O100–O106 — Program Category → Sub-Program rename', () => {
  it('O100 — OUTLET_UPLOAD_HEADERS uses "Sub-Program", not "Program Category"', () => {
    expect(OUTLET_UPLOAD_HEADERS).toContain('Sub-Program');
    expect(OUTLET_UPLOAD_HEADERS).not.toContain('Program Category');
  });

  it('O101 — parseOutletUploadRows reads the new "Sub-Program" header into programCategory', () => {
    const raw = [{
      'Outlet ID': 'OUT-001', 'Outlet Name': 'Test Shop', 'Program Name': 'Trade Loyalty',
      'Sub-Program': 'Standard', 'Outlet Type': 'SSS', 'City': 'Mumbai',
      'State': 'Maharashtra', 'XSR ID': 'ISR-M001',
    }];
    expect(parseOutletUploadRows(raw)[0].programCategory).toBe('Standard');
  });

  it('O102 — parseOutletUploadRows still reads the LEGACY "Program Category" header (alias)', () => {
    const raw = [{
      'Outlet ID': 'OUT-001', 'Outlet Name': 'Test Shop', 'Program Name': 'Trade Loyalty',
      'Program Category': 'Premium', 'Outlet Type': 'SSS', 'City': 'Mumbai',
      'State': 'Maharashtra', 'XSR ID': 'ISR-M001',
    }];
    expect(parseOutletUploadRows(raw)[0].programCategory).toBe('Premium');
  });

  it('O103 — the new "Sub-Program" header prevails when BOTH headers are present', () => {
    const raw = [{
      'Outlet ID': 'OUT-001', 'Sub-Program': 'Standard', 'Program Category': 'Premium',
    }];
    expect(parseOutletUploadRows(raw)[0].programCategory).toBe('Standard');
  });

  it('O104 — header validation accepts a file carrying the LEGACY "Program Category" header', () => {
    const legacy = OUTLET_UPLOAD_HEADERS.map(h => (h === 'Sub-Program' ? 'Program Category' : h));
    expect(validateOutletUploadHeaders(legacy)).toBeNull();
  });

  it('O105 — header validation accepts the new "Sub-Program" header', () => {
    expect(validateOutletUploadHeaders(OUTLET_UPLOAD_HEADERS)).toBeNull();
  });

  it('O106 — header validation reports "Sub-Program" missing when NEITHER header is present', () => {
    const without = OUTLET_UPLOAD_HEADERS.filter(h => h !== 'Sub-Program');
    expect(validateOutletUploadHeaders(without)).toMatch(/Sub-Program/);
  });
});

// ─── O110–O119: Latitude/Longitude geo columns (tenant-gated via geoEnabled) ──────────

describe('O110–O119 — Latitude/Longitude geo columns', () => {
  it('O110 — Latitude & Longitude are in OPTIONAL_OUTLET_HEADERS (never required)', () => {
    expect(OPTIONAL_OUTLET_HEADERS).toContain('Latitude');
    expect(OPTIONAL_OUTLET_HEADERS).toContain('Longitude');
  });

  it('O111 — header validation passes whether or not Latitude/Longitude are present', () => {
    expect(validateOutletUploadHeaders([...OUTLET_UPLOAD_HEADERS])).toBeNull();
    expect(validateOutletUploadHeaders([...OUTLET_UPLOAD_HEADERS, 'Latitude', 'Longitude'])).toBeNull();
  });

  it('O112 — parseOutletUploadRows reads Latitude/Longitude cells', () => {
    const raw = [{
      'Outlet ID': 'OUT-001', 'Outlet Name': 'Test Shop', 'Program Name': 'Trade Loyalty',
      'Sub-Program': 'Standard', 'Outlet Type': 'SSS', 'City': 'Mumbai', 'State': 'Maharashtra',
      'XSR ID': 'ISR-M001', 'Latitude': '19.0760', 'Longitude': '72.8777',
    }];
    const row = parseOutletUploadRows(raw)[0];
    expect(row.latitude).toBe('19.0760');
    expect(row.longitude).toBe('72.8777');
  });

  it('O113 — parseOutletUploadRows emits "" for absent Latitude/Longitude columns', () => {
    const raw = [{
      'Outlet ID': 'OUT-001', 'Outlet Name': 'Test Shop', 'Program Name': 'Trade Loyalty',
      'Sub-Program': 'Standard', 'Outlet Type': 'SSS', 'City': 'Mumbai', 'State': 'Maharashtra',
      'XSR ID': 'ISR-M001',
    }];
    const row = parseOutletUploadRows(raw)[0];
    expect(row.latitude).toBe('');
    expect(row.longitude).toBe('');
  });

  it('O114 — geoEnabled: a valid lat/long passes', () => {
    const result = validateOutletUpload(
      [makeRow({ latitude: '19.0760', longitude: '72.8777' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
      undefined, undefined, true,
    );
    expect(result.rows[0].status).toBe('OK');
  });

  it('O115 — geoEnabled: blank lat/long is allowed (no-op)', () => {
    const result = validateOutletUpload(
      [makeRow({ latitude: '', longitude: '' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
      undefined, undefined, true,
    );
    expect(result.rows[0].status).toBe('OK');
  });

  it('O116 — geoEnabled: an out-of-range latitude is an error', () => {
    const result = validateOutletUpload(
      [makeRow({ latitude: '91', longitude: '72.8777' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
      undefined, undefined, true,
    );
    expect(result.rows[0].status).toBe('ERROR');
    expect(result.rows[0].errors.some(e => /latitude/i.test(e))).toBe(true);
  });

  it('O117 — geoEnabled: an out-of-range / non-numeric longitude is an error', () => {
    const bad = validateOutletUpload(
      [makeRow({ latitude: '19.07', longitude: '200' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
      undefined, undefined, true,
    );
    expect(bad.rows[0].status).toBe('ERROR');
    expect(bad.rows[0].errors.some(e => /longitude/i.test(e))).toBe(true);

    const nan = validateOutletUpload(
      [makeRow({ latitude: '19.07', longitude: 'abc' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
      undefined, undefined, true,
    );
    expect(nan.rows[0].status).toBe('ERROR');
    expect(nan.rows[0].errors.some(e => /longitude/i.test(e))).toBe(true);
  });

  it('O118 — geoEnabled OFF (default): garbage lat/long is NOT validated (other tenants unaffected)', () => {
    const result = validateOutletUpload(
      [makeRow({ latitude: '999', longitude: 'nope' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
    );
    expect(result.rows[0].status).toBe('OK');
    expect(result.rows[0].errors.some(e => /latitude|longitude/i.test(e))).toBe(false);
  });

  it('O120 — geoEnabled: a lone coordinate (lat without long, or long without lat) is an error', () => {
    const latOnly = validateOutletUpload(
      [makeRow({ latitude: '19.0760', longitude: '' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
      undefined, undefined, true,
    );
    expect(latOnly.rows[0].status).toBe('ERROR');
    expect(latOnly.rows[0].errors.some(e => /together/i.test(e))).toBe(true);

    const lngOnly = validateOutletUpload(
      [makeRow({ latitude: '', longitude: '72.8777' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
      undefined, undefined, true,
    );
    expect(lngOnly.rows[0].status).toBe('ERROR');
    expect(lngOnly.rows[0].errors.some(e => /together/i.test(e))).toBe(true);
  });

  it('O119 — template: geoEnabled adds Latitude/Longitude columns; default omits them', () => {
    const base = getOutletAdditionTemplateData(['Trade Loyalty'], ['Standard'], ['RETAILER'], 'XSR');
    expect(base.headers).not.toContain('Latitude');
    expect(base.headers).not.toContain('Longitude');

    const geo = getOutletAdditionTemplateData(['Trade Loyalty'], ['Standard'], ['RETAILER'], 'XSR', true);
    expect(geo.headers).toContain('Latitude');
    expect(geo.headers).toContain('Longitude');
    // Base (non-geo) columns keep their positions — geo columns are appended at the end.
    expect(geo.headers.slice(0, base.headers.length)).toEqual(base.headers);
    // A column-reference line for each geo column is present in the Dos & Don'ts sheet.
    expect(geo.dosAndDonts.some(r => r[0] === 'Latitude')).toBe(true);
    expect(geo.dosAndDonts.some(r => r[0] === 'Longitude')).toBe(true);
  });
});

// ─── O130–O136: Bajaj leaf-hierarchy column rename ("XSR ID" → "ISR Code"), slug-gated ──────
// Internal field (xsrId) + role code (XSR) unchanged; only the COLUMN HEADER differs for Bajaj,
// with a backward-compat parse/validate alias so legacy "XSR ID" files keep working.
describe('O130–O136 — Bajaj "XSR ID" → "ISR Code" leaf column', () => {
  it('O130 — Bajaj template uses "ISR Code" (not "XSR ID"); Deoleo keeps "XSR ID"', () => {
    const bajaj = getOutletAdditionTemplateData(VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, LEAF_ROLE_CODE, false, 'bajaj');
    expect(bajaj.headers).toContain('ISR Code');
    expect(bajaj.headers).not.toContain('XSR ID');

    const deoleo = getOutletAdditionTemplateData(VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, LEAF_ROLE_CODE, false, 'deoleo');
    expect(deoleo.headers).toContain('XSR ID');
    expect(deoleo.headers).not.toContain('ISR Code');
  });

  it('O131 — default (no slug) template is byte-identical to Deoleo (keeps "XSR ID")', () => {
    const def = getOutletAdditionTemplateData(VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, LEAF_ROLE_CODE);
    expect(def.headers).toContain('XSR ID');
    expect(def.headers).not.toContain('ISR Code');
  });

  it('O132 — parseOutletUploadRows reads the Bajaj "ISR Code" header into xsrId', () => {
    const [row] = parseOutletUploadRows([{
      'Outlet ID': 'OUT-001', 'Sub-Program': 'Standard', 'Outlet Type': 'SSS', 'City': 'Mumbai',
      'State': 'MH', 'ISR Code': 'ISR-1',
    }]);
    expect(row.xsrId).toBe('ISR-1');
  });

  it('O133 — parseOutletUploadRows still reads the LEGACY "XSR ID" header (backward-compat)', () => {
    const [row] = parseOutletUploadRows([{
      'Outlet ID': 'OUT-001', 'Sub-Program': 'Standard', 'Outlet Type': 'SSS', 'City': 'Mumbai',
      'State': 'MH', 'XSR ID': 'XSR-9',
    }]);
    expect(row.xsrId).toBe('XSR-9');
  });

  it('O134 — header validation accepts a file carrying "ISR Code" instead of "XSR ID"', () => {
    const bajajHeaders = OUTLET_UPLOAD_HEADERS.map(h => (h === 'XSR ID' ? 'ISR Code' : h));
    expect(validateOutletUploadHeaders(bajajHeaders)).toBeNull();
    // ...and still accepts the legacy header set.
    expect(validateOutletUploadHeaders([...OUTLET_UPLOAD_HEADERS])).toBeNull();
  });

  it('O135 — validation error message uses the Bajaj leaf header when slug is bajaj', () => {
    const res = validateOutletUpload(
      [makeRow({ xsrId: '' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
      undefined, undefined, false, 'bajaj',
    );
    expect(res.rows[0].errors.some(e => e.includes('ISR Code'))).toBe(true);
    expect(res.rows[0].errors.some(e => e.includes('XSR ID'))).toBe(false);
  });

  it('O136 — error report columns echo the Bajaj leaf header for a bajaj upload', () => {
    const res = validateOutletUpload(
      [makeRow({ xsrId: '' })],
      [], VALID_PROGRAMS, VALID_CATEGORIES, VALID_OUTLET_TYPES, MOCK_EMPLOYEES, LEAF_ROLE_CODE,
      undefined, undefined, false, 'bajaj',
    );
    const report = buildOutletUploadErrorReport(res, [makeRow({ xsrId: '' })], 'bajaj');
    expect(report.columns).toContain('ISR Code');
    expect(report.columns).not.toContain('XSR ID');
    // Deoleo report keeps "XSR ID".
    const deoleoReport = buildOutletUploadErrorReport(res, [makeRow({ xsrId: '' })], 'deoleo');
    expect(deoleoReport.columns).toContain('XSR ID');
  });
});
