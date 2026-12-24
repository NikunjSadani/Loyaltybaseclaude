import {
  isSubstockistPolicy,
  isSubstockistSubmitterLevel,
  SS_GST_CERT_REQUIRED_MESSAGE,
  SS_PAN_CARD_REQUIRED_MESSAGE,
  SS_PAN_FORMAT_MESSAGE,
  SS_PAN_REQUIRED_MESSAGE,
  substockistSubmissionError,
} from './substockist-kyc.helper';

// Sub-Stockist KYC pure rules — platform/docs/plans/SUBSTOCKIST-KYC.md §4.
describe('substockist-kyc.helper', () => {
  it('isSubstockistPolicy: only the SUBSTOCKIST value', () => {
    expect(isSubstockistPolicy('SUBSTOCKIST')).toBe(true);
    for (const v of ['STANDARD', 'SUBSTOCKIST_ASM_DECLARATION', null, undefined, '']) expect(isSubstockistPolicy(v)).toBe(false);
  });

  describe('isSubstockistSubmitterLevel (level RANK, not role names)', () => {
    it('XSR (rank 1) and SO (rank 2) only', () => {
      expect(isSubstockistSubmitterLevel('XSR')).toBe(true);
      expect(isSubstockistSubmitterLevel('so')).toBe(true);
      for (const c of ['ASM', 'RSM', 'ZNM', 'NSM', 'ZONAL', '', null, undefined]) {
        expect(isSubstockistSubmitterLevel(c as string | null | undefined)).toBe(false);
      }
    });

    it('F6: an unknown code (e.g. ISR) falls back to the numeric ladder level — 1 or 2 only', () => {
      expect(isSubstockistSubmitterLevel('ISR', 1)).toBe(true);
      expect(isSubstockistSubmitterLevel('TSO', 2)).toBe(true);
      expect(isSubstockistSubmitterLevel('ISR', 3)).toBe(false);
      expect(isSubstockistSubmitterLevel('ISR')).toBe(false); // no level → refused (fail closed)
      expect(isSubstockistSubmitterLevel('ISR', null)).toBe(false);
      // A KNOWN code wins over a contradictory number (the canonical ladder is the authority).
      expect(isSubstockistSubmitterLevel('ASM', 1)).toBe(false);
    });
  });

  describe('substockistSubmissionError — every branch', () => {
    const base = { pan: 'ABCDE1234F', gstin: '', panEditable: true, hasGstCertificate: false, hasPanCard: true };
    it('no GSTIN + PAN card → OK', () => {
      expect(substockistSubmissionError(base)).toBeNull();
    });
    it('PAN missing (editable) → PAN required; a LOCKED missing PAN is not demanded', () => {
      expect(substockistSubmissionError({ ...base, pan: '  ' })).toBe(SS_PAN_REQUIRED_MESSAGE);
      expect(substockistSubmissionError({ ...base, pan: null, panEditable: false })).toBeNull();
    });
    it('PAN format (same regex as standard); lower-case is normalised', () => {
      expect(substockistSubmissionError({ ...base, pan: 'ABCD1234F' })).toBe(SS_PAN_FORMAT_MESSAGE);
      expect(substockistSubmissionError({ ...base, pan: 'abcde1234f' })).toBeNull();
    });
    it('no GSTIN → PAN card upload required', () => {
      expect(substockistSubmissionError({ ...base, hasPanCard: false })).toBe(SS_PAN_CARD_REQUIRED_MESSAGE);
    });
    it('GSTIN → GST certificate required; PAN card optional', () => {
      const g = { ...base, gstin: '27ABCDE1234F1Z5', hasPanCard: false };
      expect(substockistSubmissionError(g)).toBe(SS_GST_CERT_REQUIRED_MESSAGE);
      expect(substockistSubmissionError({ ...g, hasGstCertificate: true })).toBeNull();
    });
    it('GSTIN whose embedded PAN differs → mismatch message', () => {
      expect(
        substockistSubmissionError({ ...base, gstin: '27ZZZZZ9999Z1Z5', hasGstCertificate: true }),
      ).toBe('PAN must match the PAN inside the GSTIN (ZZZZZ9999Z).');
    });
  });
});
