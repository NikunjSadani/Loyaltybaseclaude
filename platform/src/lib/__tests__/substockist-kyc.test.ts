import { describe, it, expect } from 'vitest';
import {
  DECLARATION_PLACEHOLDERS, renderDeclarationPreview, substockistDocRequirement, unknownPlaceholders,
} from '../substockist-kyc';
import { NO_ACTIVE_APPROVER_TEXT, SS_WAITING_FOR_ASM_TEXT, noActiveApproverText } from '../kyc-live-approver';

describe('substockist-kyc helpers', () => {
  it('the placeholder list matches the contract §6 (12, in order)', () => {
    expect(DECLARATION_PLACEHOLDERS).toEqual([
      'approverName', 'approverRole', 'approverEmployeeCode', 'outletName', 'outletCode', 'outletAddress',
      'ownerName', 'pan', 'gstin', 'submittedByName', 'submittedAt', 'date',
    ]);
  });

  it('document requirement follows the GSTIN', () => {
    expect(substockistDocRequirement('')).toEqual({ gstCertificate: 'hidden', panCard: 'required' });
    expect(substockistDocRequirement('   ')).toEqual({ gstCertificate: 'hidden', panCard: 'required' });
    expect(substockistDocRequirement(null)).toEqual({ gstCertificate: 'hidden', panCard: 'required' });
    expect(substockistDocRequirement('27ABC')).toEqual({ gstCertificate: 'required', panCard: 'optional' });
  });

  it('preview renders every occurrence, blank → —, unknown left as-is; unknowns are listed once', () => {
    expect(renderDeclarationPreview('{pan} {pan} {gstin} {x}', { pan: 'P', gstin: ' ' })).toBe('P P — {x}');
    expect(unknownPlaceholders('{a} {pan} {a} {b}')).toEqual(['a', 'b']);
  });

  it('no-approver text: Sub-Stockist → the server line (fallback the contract text); STANDARD → the one existing text', () => {
    expect(noActiveApproverText({ kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION', awaitingMessage: 'Waiting X' })).toBe('Waiting X');
    expect(noActiveApproverText({ approverDeclaration: { signed: false }, awaitingMessage: '' })).toBe(SS_WAITING_FOR_ASM_TEXT);
    expect(noActiveApproverText({ approverDeclaration: null, awaitingMessage: 'Waiting X' })).toBe(NO_ACTIVE_APPROVER_TEXT);
    expect(noActiveApproverText({})).toBe(NO_ACTIVE_APPROVER_TEXT);
  });
});
