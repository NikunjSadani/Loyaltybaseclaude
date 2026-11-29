/**
 * kyc-bulk-verify.ts
 *
 * Pure, deterministic parser for the Gifsy-filled KYC approval sheet (Lane A).
 * No DB, no I/O — pure input → output.  Ported from platform/src/lib/kyc-bulk-verify.ts.
 *
 * Spec: docs/plans/reconcile/P3-onboarding-kyc.md §6
 *       docs/plans/KYC-APPROVAL-REVAMP.md § The bulk flow (Lane A — step 3)
 *
 * Types are self-contained here (do NOT import from platform's @/types).
 */

import { KycFieldKey } from '@prisma/client';
import { KYC_FIELD_ORDER, kycFieldDecisionHeader, kycFieldHeaderLabels, kycFieldRemarkHeader } from './kyc-review-dump';

// ─── Public types ─────────────────────────────────────────────────────────────

/** A per-field update that the commit will upsert.  Decision is terminal only. */
export interface KycFieldUpdate {
  decision: 'APPROVED' | 'REJECTED';
  remark?: string;
}

/** One row's worth of validated updates (may have 0 fieldUpdates for a fully-blank row). */
export interface KycVerifyUpdate {
  submissionId: string;
  /** Spreadsheet row (1 = header) — shown to the operator on a commit failure. */
  rowNumber: number;
  fields: Partial<Record<KycFieldKey, KycFieldUpdate>>;
}

/** A row that could not be parsed; skipped from `updates`. */
export interface KycVerifyRowError {
  rowNumber: number;
  submissionId: string;
  message: string;
}

export interface KycVerifyParseResult {
  updates: KycVerifyUpdate[];
  errors: KycVerifyRowError[];
  summary: {
    rowsParsed: number;
    fieldsSet: number;
    errors: number;
  };
}

// ─── Header aliases (new + old field labels) ────────────────────────────────────

function cellText(row: Record<string, unknown>, header: string): string {
  const v = row[header];
  return v == null ? '' : String(v).trim();
}

/**
 * The Decision/Remark of one field from whichever of its header labels the sheet carries (`labels` = new first, then
 * old). The first label with a non-blank decision wins; its remark is that label's remark (falling back to the other
 * label's remark when blank, so a remark typed in the old column next to a decision in the new one is not dropped).
 * Two non-blank decisions that differ (case-insensitive, APPROVE ≡ APPROVED, REJECT ≡ REJECTED) → `conflict`.
 */
function pickFieldColumns(
  row: Record<string, unknown>,
  labels: string[],
): { conflict: true } | { conflict: false; label: string; rawDecision: string; rawRemark: string } {
  const cols = labels.map((label) => ({
    label,
    decision: cellText(row, kycFieldDecisionHeader(label)),
    remark: cellText(row, kycFieldRemarkHeader(label)),
  }));
  const withDecision = cols.filter((c) => c.decision !== '');
  const canon = (d: string) => {
    const u = d.toUpperCase();
    return u === 'APPROVED' ? 'APPROVE' : u === 'REJECTED' ? 'REJECT' : u;
  };
  if (withDecision.length > 1 && new Set(withDecision.map((c) => canon(c.decision))).size > 1) return { conflict: true };
  const chosen = withDecision[0] ?? cols[0];
  const rawRemark = chosen.remark || (cols.find((c) => c.remark !== '')?.remark ?? '');
  return { conflict: false, label: chosen.label, rawDecision: chosen.decision, rawRemark };
}

// ─── Parser ───────────────────────────────────────────────────────────────────

/**
 * Parses and validates rows from a Gifsy-filled KYC approval sheet.
 *
 * Decision rules per field:
 *   blank                            → skip field (merge semantics: blank never clears)
 *   APPROVE / APPROVED (case-insensitive) → APPROVED (remark optional)
 *   REJECT  / REJECTED (case-insensitive) → REJECTED (requires non-empty remark, else row error)
 *   anything else                         → row error "… is not APPROVE/REJECT"
 *
 * Row-level rules:
 *   Unknown or blank Submission ID → row error (skipped from updates)
 *   Any field-level error on the row → entire row becomes a row error (no partial updates)
 *
 * @param rawRows            Sheet rows keyed by header label (from XLSX.utils.sheet_to_json).
 * @param validSubmissionIds Set of known PENDING_GIFSY submission IDs for this tenant.
 */
export function parseKycApprovalSheet(
  rawRows: Record<string, unknown>[],
  validSubmissionIds: Set<string>,
): KycVerifyParseResult {
  const updates: KycVerifyUpdate[] = [];
  const errors: KycVerifyRowError[] = [];
  let totalFieldsSet = 0;

  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i] as Record<string, string>;
    const rowNumber = i + 2; // row 1 = header; data rows start at 2
    const rowErrors: string[] = [];

    // ── Submission ID ──────────────────────────────────────────────────────────
    const submissionId = (row['Submission ID'] ?? '').toString().trim();
    if (!submissionId || !validSubmissionIds.has(submissionId)) {
      rowErrors.push('Unknown or missing Submission ID');
    }

    // ── Parse per-field decisions ──────────────────────────────────────────────
    const fieldUpdates: Partial<Record<KycFieldKey, KycFieldUpdate>> = {};
    const fieldErrors: string[] = [];

    for (const { key } of KYC_FIELD_ORDER) {
      // Government Registration Document (KYC-GOV-REGISTRATION-DESIGN.md §10, decision 13): a flag-ON dump renames
      // GST_DOCUMENT → "Government Registration Document" and GST_VALIDATION → "PAN Check". Accept BOTH the new and the
      // old header; when both carry a non-blank decision they must agree, else the whole row is an error (never guess).
      const labels = kycFieldHeaderLabels(key); // [new, old] or [label]
      const picked = pickFieldColumns(row, labels);
      if (picked.conflict) {
        fieldErrors.push(`Conflicting decisions for ${labels[0]} (${labels[1]}) in the old and new columns`);
        continue;
      }
      const { label, rawDecision, rawRemark } = picked;

      if (rawDecision === '') continue; // blank → skip this field (merge semantics)

      const decisionUp = rawDecision.toUpperCase();

      if (decisionUp === 'APPROVE' || decisionUp === 'APPROVED') {
        fieldUpdates[key] = {
          decision: 'APPROVED',
          ...(rawRemark ? { remark: rawRemark } : {}),
        };
      } else if (decisionUp === 'REJECT' || decisionUp === 'REJECTED') {
        if (!rawRemark) {
          fieldErrors.push(`${label} rejected without a remark`);
        } else {
          fieldUpdates[key] = { decision: 'REJECTED', remark: rawRemark };
        }
      } else {
        fieldErrors.push(`${label} decision "${rawDecision}" is not APPROVE/REJECT`);
      }
    }

    rowErrors.push(...fieldErrors);

    // ── If any errors → record and skip ───────────────────────────────────────
    if (rowErrors.length > 0) {
      errors.push({
        rowNumber,
        submissionId: submissionId || '(blank)',
        message: rowErrors.join('; '),
      });
      continue;
    }

    // ── Emit update (blank-field-only rows are valid but add 0 to fieldsSet) ──
    const fieldsCount = Object.keys(fieldUpdates).length;
    totalFieldsSet += fieldsCount;

    updates.push({ submissionId, rowNumber, fields: fieldUpdates });
  }

  return {
    updates,
    errors,
    summary: {
      rowsParsed: rawRows.length,
      fieldsSet: totalFieldsSet,
      errors: errors.length,
    },
  };
}
