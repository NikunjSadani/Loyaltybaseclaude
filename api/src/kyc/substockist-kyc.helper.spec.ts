import {
  DECLARATION_PLACEHOLDERS,
  declarationTextHash,
  istDate,
  istDateTime,
  isSubstockistSubmitterLevel,
  maskPhone,
  normalizeDeclarationTemplate,
  renderDeclaration,
  SS_GST_CERT_REQUIRED_MESSAGE,
  SS_PAN_CARD_REQUIRED_MESSAGE,
  SS_PAN_FORMAT_MESSAGE,
  SS_PAN_REQUIRED_MESSAGE,
  substockistSubmissionError,
} from './substockist-kyc.helper';

// Sub-Stockist KYC pure rules — platform/docs/plans/SUBSTOCKIST-KYC.md §2 / §4 / §6.
describe('substockist-kyc.helper', () => {
  describe('normalizeDeclarationTemplate', () => {
    it('null / empty / whitespace → not configured (null)', () => {
      expect(normalizeDeclarationTemplate(null)).toEqual({ value: null });
      expect(normalizeDeclarationTemplate('')).toEqual({ value: null });
      expect(normalizeDeclarationTemplate('  \n ')).toEqual({ value: null });
    });
    it('keeps the wording exactly (only CRLF → LF) and accepts every documented placeholder', () => {
      const all = DECLARATION_PLACEHOLDERS.map((p) => `{${p}}`).join(' ');
      expect(normalizeDeclarationTemplate(`Line 1\r\n  ${all}`)).toEqual({ value: `Line 1\n  ${all}` });
    });
    it('refuses an unknown placeholder, naming it', () => {
      const r = normalizeDeclarationTemplate('I, {approverName}, {foo} and {Pan}');
      expect(r).toEqual({ error: expect.stringContaining('{foo}, {Pan}') });
    });
    it('refuses over 8000 characters and a non-string', () => {
      expect(normalizeDeclarationTemplate('x'.repeat(8001))).toEqual({ error: expect.stringContaining('max 8000') });
      expect(normalizeDeclarationTemplate(42)).toEqual({ error: expect.any(String) });
    });
  });

  describe('renderDeclaration', () => {
    it('replaces every occurrence; blank values render as —', () => {
      const t = '{approverName} ({approverRole}) / {approverName} / gst {gstin} / code {approverEmployeeCode}';
      expect(renderDeclaration(t, { approverName: 'Ravi', approverRole: 'RSM', gstin: 'N/A', approverEmployeeCode: '' })).toBe(
        'Ravi (RSM) / Ravi / gst N/A / code —',
      );
    });
    it('the hash is a stable sha256 of the exact text', () => {
      expect(declarationTextHash('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
      expect(declarationTextHash('abc ')).not.toBe(declarationTextHash('abc'));
    });
  });

  describe('IST formatting', () => {
    it('formats in IST (UTC+5:30), across the date line', () => {
      const d = new Date('2026-12-23T19:00:00.000Z'); // 00:30 IST on the 24th
      expect(istDate(d)).toBe('24-Dec-2026');
      expect(istDateTime(d)).toBe('24-Dec-2026 00:30');
    });
  });

  describe('isSubstockistSubmitterLevel (level RANK, not role names)', () => {
    it('XSR (rank 1) and SO (rank 2) only', () => {
      expect(isSubstockistSubmitterLevel('XSR')).toBe(true);
      expect(isSubstockistSubmitterLevel('so')).toBe(true);
      for (const c of ['ASM', 'RSM', 'ZNM', 'NSM', 'ZONAL', '', null, undefined]) {
        expect(isSubstockistSubmitterLevel(c as string | null | undefined)).toBe(false);
      }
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

  it('maskPhone', () => {
    expect(maskPhone('9876543210')).toBe('******3210');
    expect(maskPhone('')).toBeNull();
  });
});
