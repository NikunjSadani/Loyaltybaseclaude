/**
 * Tests for parseKycApprovalSheet — the pure Lane A bulk-verify parser.
 * Ported from platform/src/lib/kyc-bulk-verify.ts; self-contained (no mocks).
 */

import { KYC_FIELD_ORDER, kycFieldDecisionHeader, kycFieldHeaderLabels, kycFieldRemarkHeader } from './kyc-review-dump';
import { parseKycApprovalSheet } from './kyc-bulk-verify';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const SUB_ID = 'sub-valid-001';
const VALID_IDS = new Set([SUB_ID, 'sub-valid-002']);

/** Build a raw row with a given Submission ID and optional per-field overrides. */
function buildRow(
  submissionId: string,
  fields: Partial<Record<string, { decision?: string; remark?: string }>> = {},
): Record<string, unknown> {
  const row: Record<string, unknown> = { 'Submission ID': submissionId };
  for (const { label } of KYC_FIELD_ORDER) {
    row[kycFieldDecisionHeader(label)] = fields[label]?.decision ?? '';
    row[kycFieldRemarkHeader(label)] = fields[label]?.remark ?? '';
  }
  return row;
}

/** Short label-alias for the first field ('Payment (Bank/UPI)') */
const PAY_LABEL = KYC_FIELD_ORDER[0].label; // 'Payment (Bank/UPI)'
const GST_V_LABEL = KYC_FIELD_ORDER[1].label; // 'GST Validation'
const OWNER_LABEL = KYC_FIELD_ORDER[6].label; // 'Owner Photo'

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('parseKycApprovalSheet', () => {
  // ── Empty sheet ─────────────────────────────────────────────────────────────
  it('returns empty arrays and zero counts for an empty sheet', () => {
    const result = parseKycApprovalSheet([], VALID_IDS);
    expect(result.updates).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.summary).toEqual({ rowsParsed: 0, fieldsSet: 0, errors: 0 });
  });

  // ── Blank Submission ID ──────────────────────────────────────────────────────
  it('records a row error for a blank Submission ID', () => {
    const result = parseKycApprovalSheet([buildRow('')], VALID_IDS);
    expect(result.updates).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].submissionId).toBe('(blank)');
    expect(result.errors[0].message).toContain('Unknown or missing Submission ID');
    expect(result.errors[0].rowNumber).toBe(2);
  });

  // ── Unknown Submission ID ────────────────────────────────────────────────────
  it('records a row error for an unknown Submission ID', () => {
    const result = parseKycApprovalSheet([buildRow('UNKNOWN-ID')], VALID_IDS);
    expect(result.updates).toHaveLength(0);
    expect(result.errors[0].submissionId).toBe('UNKNOWN-ID');
  });

  // ── All blank fields → valid update with 0 fields (blank row is still valid) ─
  it('accepts a fully-blank row (no fields set) as a valid update with 0 fieldUpdates', () => {
    const result = parseKycApprovalSheet([buildRow(SUB_ID)], VALID_IDS);
    expect(result.errors).toHaveLength(0);
    expect(result.updates).toHaveLength(1);
    expect(result.updates[0].submissionId).toBe(SUB_ID);
    expect(Object.keys(result.updates[0].fields)).toHaveLength(0);
    expect(result.summary.fieldsSet).toBe(0);
  });

  // ── APPROVE / APPROVED case-insensitive → APPROVED ──────────────────────────
  it('maps APPROVE → APPROVED', () => {
    const result = parseKycApprovalSheet(
      [buildRow(SUB_ID, { [PAY_LABEL]: { decision: 'APPROVE' } })],
      VALID_IDS,
    );
    expect(result.errors).toHaveLength(0);
    expect(result.updates[0].fields['PAYMENT']?.decision).toBe('APPROVED');
  });

  it('maps APPROVED (already) → APPROVED', () => {
    const result = parseKycApprovalSheet(
      [buildRow(SUB_ID, { [PAY_LABEL]: { decision: 'APPROVED' } })],
      VALID_IDS,
    );
    expect(result.updates[0].fields['PAYMENT']?.decision).toBe('APPROVED');
  });

  it('is case-insensitive for APPROVE', () => {
    const result = parseKycApprovalSheet(
      [buildRow(SUB_ID, { [PAY_LABEL]: { decision: 'approve' } })],
      VALID_IDS,
    );
    expect(result.updates[0].fields['PAYMENT']?.decision).toBe('APPROVED');
  });

  // ── REJECT with remark → REJECTED ───────────────────────────────────────────
  it('maps REJECT with remark → REJECTED', () => {
    const result = parseKycApprovalSheet(
      [buildRow(SUB_ID, { [PAY_LABEL]: { decision: 'REJECT', remark: 'Bank name mismatch' } })],
      VALID_IDS,
    );
    expect(result.errors).toHaveLength(0);
    expect(result.updates[0].fields['PAYMENT']).toEqual({
      decision: 'REJECTED',
      remark: 'Bank name mismatch',
    });
  });

  it('maps REJECTED (long form) with remark → REJECTED', () => {
    const result = parseKycApprovalSheet(
      [buildRow(SUB_ID, { [PAY_LABEL]: { decision: 'REJECTED', remark: 'A reason' } })],
      VALID_IDS,
    );
    expect(result.updates[0].fields['PAYMENT']?.decision).toBe('REJECTED');
  });

  // ── REJECT without remark → row error ───────────────────────────────────────
  it('errors a row when REJECT has no remark', () => {
    const result = parseKycApprovalSheet(
      [buildRow(SUB_ID, { [PAY_LABEL]: { decision: 'REJECT', remark: '' } })],
      VALID_IDS,
    );
    expect(result.updates).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].message).toMatch(/rejected without a remark/i);
  });

  // ── Unknown decision → row error ─────────────────────────────────────────────
  it('errors a row for an unrecognised decision string', () => {
    const result = parseKycApprovalSheet(
      [buildRow(SUB_ID, { [PAY_LABEL]: { decision: 'OK' } })],
      VALID_IDS,
    );
    expect(result.updates).toHaveLength(0);
    expect(result.errors[0].message).toMatch(/is not APPROVE\/REJECT/i);
  });

  // ── Multiple field errors on one row → combined message ─────────────────────
  it('combines multiple field errors on one row into one errors entry', () => {
    const result = parseKycApprovalSheet(
      [
        buildRow(SUB_ID, {
          [PAY_LABEL]: { decision: 'REJECT', remark: '' },        // remark missing
          [GST_V_LABEL]: { decision: 'OK' },                       // unknown
          [OWNER_LABEL]: { decision: 'REJECT', remark: '' },       // remark missing
        }),
      ],
      VALID_IDS,
    );
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].message).toContain('rejected without a remark');
    expect(result.errors[0].message).toContain('is not APPROVE/REJECT');
  });

  // ── One errored row does not affect other rows ────────────────────────────────
  it('isolates a row error — the other row succeeds', () => {
    const result = parseKycApprovalSheet(
      [
        buildRow(SUB_ID, { [PAY_LABEL]: { decision: 'APPROVE' } }),
        buildRow('sub-valid-002', { [PAY_LABEL]: { decision: 'REJECT', remark: '' } }),
      ],
      VALID_IDS,
    );
    expect(result.updates).toHaveLength(1);
    expect(result.updates[0].submissionId).toBe(SUB_ID);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].submissionId).toBe('sub-valid-002');
  });

  // ── Summary accounting ────────────────────────────────────────────────────────
  it('counts rowsParsed, fieldsSet, and errors correctly', () => {
    const result = parseKycApprovalSheet(
      [
        buildRow(SUB_ID, {
          [PAY_LABEL]: { decision: 'APPROVE' },
          [OWNER_LABEL]: { decision: 'APPROVE' },
        }),
        buildRow('UNKNOWN', { [PAY_LABEL]: { decision: 'APPROVE' } }),
      ],
      VALID_IDS,
    );
    expect(result.summary.rowsParsed).toBe(2);
    expect(result.summary.fieldsSet).toBe(2); // only from the successful row
    expect(result.summary.errors).toBe(1);
  });

  // ── Blank cells skip the field (merge semantics) ────────────────────────────
  it('skips fields whose decision cell is blank (merge — never clears existing state)', () => {
    const result = parseKycApprovalSheet(
      [buildRow(SUB_ID, { [PAY_LABEL]: { decision: 'APPROVE' } })],
      VALID_IDS,
    );
    // Only PAYMENT is set; the other 6 are absent from the update's fields map
    expect(Object.keys(result.updates[0].fields)).toEqual(['PAYMENT']);
  });

  // ── Row numbers are 1-indexed from Excel perspective ────────────────────────
  it('assigns rowNumber=2 to the first data row', () => {
    const result = parseKycApprovalSheet(
      [buildRow('UNKNOWN')],
      new Set<string>(),
    );
    expect(result.errors[0].rowNumber).toBe(2);
  });

  it('assigns rowNumber=3 to the second data row', () => {
    const result = parseKycApprovalSheet(
      [buildRow(SUB_ID), buildRow('UNKNOWN')],
      VALID_IDS,
    );
    expect(result.errors[0].rowNumber).toBe(3);
  });

  // ── All 7 fields approved ────────────────────────────────────────────────────
  it('parses all 7 APPROVE fields correctly', () => {
    const allFields: Record<string, { decision: string }> = {};
    for (const { label } of KYC_FIELD_ORDER) allFields[label] = { decision: 'APPROVE' };
    const result = parseKycApprovalSheet([buildRow(SUB_ID, allFields)], VALID_IDS);
    expect(result.errors).toHaveLength(0);
    expect(Object.keys(result.updates[0].fields)).toHaveLength(7);
    for (const key of Object.keys(result.updates[0].fields)) {
      expect(result.updates[0].fields[key as keyof typeof result.updates[0]['fields']]?.decision).toBe('APPROVED');
    }
    expect(result.summary.fieldsSet).toBe(7);
  });
});

// ─── Government Registration Document header aliases (KYC-GOV-REGISTRATION-DESIGN.md §10, decision 13) ──────────

describe('parseKycApprovalSheet — old AND new field headers', () => {
  const NEW_DOC = 'Government Registration Document';
  const NEW_VAL = 'PAN Check';
  const OLD_DOC = 'GST Document';
  const OLD_VAL = 'GST Validation';

  /** A flag-ON (renamed) sheet row: new GST_DOCUMENT / GST_VALIDATION headers, every other field as before. */
  function buildNewRow(
    submissionId: string,
    fields: Partial<Record<string, { decision?: string; remark?: string }>> = {},
  ): Record<string, unknown> {
    const rename: Record<string, string> = { [OLD_DOC]: NEW_DOC, [OLD_VAL]: NEW_VAL };
    const row: Record<string, unknown> = { 'Submission ID': submissionId };
    for (const { label } of KYC_FIELD_ORDER) {
      const l = rename[label] ?? label;
      row[kycFieldDecisionHeader(l)] = fields[l]?.decision ?? '';
      row[kycFieldRemarkHeader(l)] = fields[l]?.remark ?? '';
    }
    return row;
  }

  it('kycFieldHeaderLabels: [new, old] for the two renamed fields, [label] for the rest', () => {
    expect(kycFieldHeaderLabels('GST_DOCUMENT')).toEqual([NEW_DOC, OLD_DOC]);
    expect(kycFieldHeaderLabels('GST_VALIDATION')).toEqual([NEW_VAL, OLD_VAL]);
    expect(kycFieldHeaderLabels('PAYMENT')).toEqual(['Payment (Bank/UPI)']);
    expect(kycFieldHeaderLabels('OWNER_PHOTO')).toEqual(['Owner Photo']);
  });

  it('OLD headers (every flag-OFF / pre-change file) parse exactly as before', () => {
    const r = parseKycApprovalSheet(
      [buildRow(SUB_ID, { [OLD_DOC]: { decision: 'APPROVE' }, [OLD_VAL]: { decision: 'REJECT', remark: 'PAN off' } })],
      VALID_IDS,
    );
    expect(r.errors).toEqual([]);
    expect(r.updates[0].fields.GST_DOCUMENT).toEqual({ decision: 'APPROVED' });
    expect(r.updates[0].fields.GST_VALIDATION).toEqual({ decision: 'REJECTED', remark: 'PAN off' });
  });

  it('NEW headers (flag-ON dump) map to the same field keys', () => {
    const r = parseKycApprovalSheet(
      [buildNewRow(SUB_ID, { [NEW_DOC]: { decision: 'reject', remark: 'blurry FSSAI' }, [NEW_VAL]: { decision: 'approved' } })],
      VALID_IDS,
    );
    expect(r.errors).toEqual([]);
    expect(r.updates[0].fields.GST_DOCUMENT).toEqual({ decision: 'REJECTED', remark: 'blurry FSSAI' });
    expect(r.updates[0].fields.GST_VALIDATION).toEqual({ decision: 'APPROVED' });
    expect(r.summary.fieldsSet).toBe(2);
  });

  it('NEW header REJECT without a remark → row error naming the new label', () => {
    const r = parseKycApprovalSheet([buildNewRow(SUB_ID, { [NEW_VAL]: { decision: 'REJECT' } })], VALID_IDS);
    expect(r.updates).toHaveLength(0);
    expect(r.errors[0].message).toContain('PAN Check rejected without a remark');
  });

  it('BOTH columns present and AGREEING (APPROVE ≡ approved) → accepted once', () => {
    const row = {
      ...buildRow(SUB_ID, { [OLD_DOC]: { decision: 'APPROVE' } }),
      ...buildNewRow(SUB_ID, { [NEW_DOC]: { decision: 'approved' } }),
    };
    const r = parseKycApprovalSheet([row], VALID_IDS);
    expect(r.errors).toEqual([]);
    expect(r.updates[0].fields.GST_DOCUMENT).toEqual({ decision: 'APPROVED' });
    expect(r.summary.fieldsSet).toBe(1);
  });

  it('BOTH present, agreeing REJECT, remark only in the OLD column → remark kept (no silent drop)', () => {
    const row = {
      ...buildRow(SUB_ID, { [OLD_VAL]: { decision: 'REJECT', remark: 'PAN mismatch' } }),
      ...buildNewRow(SUB_ID, { [NEW_VAL]: { decision: 'REJECTED' } }),
    };
    const r = parseKycApprovalSheet([row], VALID_IDS);
    expect(r.errors).toEqual([]);
    expect(r.updates[0].fields.GST_VALIDATION).toEqual({ decision: 'REJECTED', remark: 'PAN mismatch' });
  });

  it('BOTH present with one blank → the non-blank one wins', () => {
    const row = {
      ...buildRow(SUB_ID, { [OLD_DOC]: { decision: 'REJECT', remark: 'old doc' } }),
      ...buildNewRow(SUB_ID, {}),
    };
    const r = parseKycApprovalSheet([row], VALID_IDS);
    expect(r.errors).toEqual([]);
    expect(r.updates[0].fields.GST_DOCUMENT).toEqual({ decision: 'REJECTED', remark: 'old doc' });
  });

  it('BOTH present with DIFFERENT non-blank decisions → the whole row is an error (no partial update)', () => {
    const row = {
      ...buildRow(SUB_ID, { [OLD_VAL]: { decision: 'APPROVE' }, [PAY_LABEL]: { decision: 'APPROVE' } }),
      ...buildNewRow(SUB_ID, { [NEW_VAL]: { decision: 'REJECT', remark: 'bad PAN' }, [PAY_LABEL]: { decision: 'APPROVE' } }),
    };
    const r = parseKycApprovalSheet([row], VALID_IDS);
    expect(r.updates).toHaveLength(0);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0].message).toBe('Conflicting decisions for PAN Check (GST Validation) in the old and new columns');
  });
});
