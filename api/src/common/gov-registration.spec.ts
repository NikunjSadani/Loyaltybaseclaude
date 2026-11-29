import {
  FSSAI_REGEX,
  GOV_REG_DOC_TYPES,
  GOV_REG_LABELS,
  GOV_REG_NON_GST_TYPES,
  GOV_REG_NUMBER_REQUIRED,
  PAN_REGEX,
  UDYAM_REGEX,
  govRegDisplayLabel,
  govRegNameError,
  govRegNumberError,
  govRegistrationFromDocs,
  isGovRegType,
  isGovRegistrationEnabled,
  isNonGstGovRegType,
  maskGovRegNumber,
  normalizeGovRegNumber,
} from './gov-registration';

describe('gov-registration contract (KYC-GOV-REGISTRATION-DESIGN §4.1)', () => {
  it('type lists: GST first, 5 non-GST, 4 number-required, labels per decision 19', () => {
    expect(GOV_REG_DOC_TYPES[0]).toBe('GST_CERTIFICATE');
    expect(GOV_REG_DOC_TYPES).toHaveLength(6);
    expect([...GOV_REG_NON_GST_TYPES]).toEqual([
      'GOVREG_FSSAI_LICENSE', 'GOVREG_TRADE_LICENSE', 'GOVREG_SHOP_ESTABLISHMENT', 'GOVREG_UDYAM_CERTIFICATE', 'GOVREG_OTHER',
    ]);
    expect([...GOV_REG_NUMBER_REQUIRED].sort()).toEqual(
      ['GOVREG_FSSAI_LICENSE', 'GOVREG_SHOP_ESTABLISHMENT', 'GOVREG_TRADE_LICENSE', 'GOVREG_UDYAM_CERTIFICATE'],
    );
    expect(GOV_REG_LABELS.GOVREG_FSSAI_LICENSE).toBe('FSSAI License');
    expect(GOV_REG_LABELS.GOVREG_TRADE_LICENSE).toBe('Trade License');
    expect(GOV_REG_LABELS.GOVREG_OTHER).toBe('Others');
  });

  it('isGovRegistrationEnabled: ON only for a stored true', () => {
    expect(isGovRegistrationEnabled({ kycGovRegistrationDoc: true })).toBe(true);
    for (const f of [undefined, null, {}, [], 'x', { kycGovRegistrationDoc: false }, { kycGovRegistrationDoc: 'true' }, { kycGovRegistrationDoc: 1 }]) {
      expect(isGovRegistrationEnabled(f)).toBe(false);
    }
  });

  it('isGovRegType / isNonGstGovRegType — address-proof types are NOT registration types', () => {
    expect(isGovRegType('GST_CERTIFICATE')).toBe(true);
    expect(isGovRegType('GOVREG_OTHER')).toBe(true);
    for (const t of ['SHOP_ESTABLISHMENT', 'TRADE_LICENSE', 'OTHER', '', null, 5]) expect(isGovRegType(t)).toBe(false);
    expect(isNonGstGovRegType('GST_CERTIFICATE')).toBe(false);
    expect(isNonGstGovRegType('GOVREG_FSSAI_LICENSE')).toBe(true);
    expect(isNonGstGovRegType('SHOP_ESTABLISHMENT')).toBe(false);
  });

  it('normalizeGovRegNumber: trim, collapse whitespace, upper-case, blank → null', () => {
    expect(normalizeGovRegNumber('  udyam-mh-01-1234567 ')).toBe('UDYAM-MH-01-1234567');
    expect(normalizeGovRegNumber('tl   12 \t ab')).toBe('TL 12 AB');
    expect(normalizeGovRegNumber('   ')).toBeNull();
    expect(normalizeGovRegNumber('')).toBeNull();
    expect(normalizeGovRegNumber(null)).toBeNull();
    expect(normalizeGovRegNumber(undefined)).toBeNull();
  });

  it('FSSAI: exactly 14 digits (13 / 15 / letters rejected)', () => {
    const msg = 'FSSAI License number must be exactly 14 digits.';
    expect(govRegNumberError('GOVREG_FSSAI_LICENSE', '1'.repeat(14), true)).toBeNull();
    expect(govRegNumberError('GOVREG_FSSAI_LICENSE', '1'.repeat(13), true)).toBe(msg);
    expect(govRegNumberError('GOVREG_FSSAI_LICENSE', '1'.repeat(15), true)).toBe(msg);
    expect(govRegNumberError('GOVREG_FSSAI_LICENSE', '1234567890123A', true)).toBe(msg);
    expect(govRegNumberError('GOVREG_FSSAI_LICENSE', null, true)).toBe(msg);
    expect(FSSAI_REGEX.test('12345678901234')).toBe(true);
  });

  it('Udyam: pattern after normalization (lower-case input OK)', () => {
    const msg = 'Udyam number must look like UDYAM-XX-00-0000000.';
    expect(govRegNumberError('GOVREG_UDYAM_CERTIFICATE', normalizeGovRegNumber('udyam-mh-01-1234567'), true)).toBeNull();
    expect(govRegNumberError('GOVREG_UDYAM_CERTIFICATE', 'UDYAM-MH-1-1234567', true)).toBe(msg);
    expect(govRegNumberError('GOVREG_UDYAM_CERTIFICATE', 'UDYAM-MH-01-123456', true)).toBe(msg);
    expect(govRegNumberError('GOVREG_UDYAM_CERTIFICATE', 'udyam-mh-01-1234567', true)).toBe(msg); // un-normalized
    expect(govRegNumberError('GOVREG_UDYAM_CERTIFICATE', null, true)).toBe(msg);
    expect(UDYAM_REGEX.test('UDYAM-KA-12-0000001')).toBe(true);
  });

  it('Trade / Shop & Est: required, 1–50 characters', () => {
    expect(govRegNumberError('GOVREG_TRADE_LICENSE', 'X'.repeat(50), true)).toBeNull();
    expect(govRegNumberError('GOVREG_TRADE_LICENSE', 'X'.repeat(51), true)).toBe(
      'Trade License number is required (up to 50 characters).',
    );
    expect(govRegNumberError('GOVREG_SHOP_ESTABLISHMENT', null, true)).toBe(
      'Shop & Establishment number is required (up to 50 characters).',
    );
    expect(govRegNumberError('GOVREG_SHOP_ESTABLISHMENT', 'SE/2026/1', true)).toBeNull();
  });

  it('not required (SO variant / Others): blank OK, a provided value is still checked', () => {
    expect(govRegNumberError('GOVREG_FSSAI_LICENSE', null, false)).toBeNull();
    expect(govRegNumberError('GOVREG_FSSAI_LICENSE', '123', false)).toBe('FSSAI License number must be exactly 14 digits.');
    expect(govRegNumberError('GOVREG_TRADE_LICENSE', '', false)).toBeNull();
    expect(govRegNumberError('GOVREG_OTHER', null, false)).toBeNull();
    expect(govRegNumberError('GOVREG_OTHER', 'ABC', false)).toBeNull();
    expect(govRegNumberError('GOVREG_OTHER', 'X'.repeat(51), false)).toBe('Registration No. can be up to 50 characters.');
  });

  it('GST_CERTIFICATE: never a registration-number error (GSTIN has its own checks)', () => {
    expect(govRegNumberError('GST_CERTIFICATE', null, true)).toBeNull();
    expect(govRegNumberError('GST_CERTIFICATE', 'garbage', true)).toBeNull();
  });

  it('govRegNameError: 2–80 after trim', () => {
    const msg = 'Document name is required (2–80 characters).';
    expect(govRegNameError(null, true)).toBe(msg);
    expect(govRegNameError('   ', true)).toBe(msg);
    expect(govRegNameError(' a ', true)).toBe(msg);
    expect(govRegNameError(' ab ', true)).toBeNull();
    expect(govRegNameError('x'.repeat(80), true)).toBeNull();
    expect(govRegNameError('x'.repeat(81), true)).toBe(msg);
    expect(govRegNameError(null, false)).toBeNull();
    expect(govRegNameError('a', false)).toBe(msg);
  });

  it('govRegDisplayLabel', () => {
    expect(govRegDisplayLabel('GST_CERTIFICATE')).toBe('GST Certificate');
    expect(govRegDisplayLabel('GOVREG_OTHER', '  Panchayat NOC ')).toBe('Others — Panchayat NOC');
    expect(govRegDisplayLabel('GOVREG_OTHER', '')).toBe('Others');
    expect(govRegDisplayLabel('GOVREG_OTHER', null)).toBe('Others');
    expect(govRegDisplayLabel('GOVREG_FSSAI_LICENSE', 'ignored')).toBe('FSSAI License');
  });

  it('maskGovRegNumber: like maskPartnerSensitiveFields', () => {
    expect(maskGovRegNumber('12345678901234')).toBe('****1234');
    expect(maskGovRegNumber('1234')).toBe('****');
    expect(maskGovRegNumber('12')).toBe('****');
    expect(maskGovRegNumber('')).toBe('');
    expect(maskGovRegNumber(null)).toBeNull();
  });

  it('PAN_REGEX', () => {
    expect(PAN_REGEX.test('ABCDE1234F')).toBe(true);
    expect(PAN_REGEX.test('abcde1234f')).toBe(false);
    expect(PAN_REGEX.test('ABCD1234F')).toBe(false);
  });

  describe('govRegistrationFromDocs', () => {
    const now = Date.now();
    const at = (msAgo: number) => new Date(now - msAgo);

    it('legacy: no registration doc + no GSTIN → type null', () => {
      const s = govRegistrationFromDocs([{ documentType: 'SHOP_ESTABLISHMENT' }, { documentType: 'OTHER', metadata: { label: 'x' } }], null);
      expect(s).toEqual({ type: null, label: null, number: null, name: null, isGst: false, inherited: false, invoiceGstinSource: 'NONE' });
    });

    it('legacy with GSTIN and no doc → GST, number = GSTIN', () => {
      const s = govRegistrationFromDocs([], ' 19ABCDE1234F1Z5 ');
      expect(s.type).toBe('GST_CERTIFICATE');
      expect(s.isGst).toBe(true);
      expect(s.number).toBe('19ABCDE1234F1Z5');
      expect(s.label).toBe('GST Certificate');
      expect(s.invoiceGstinSource).toBe('OWN');
    });

    it('GST cert row → number = GSTIN (row metadata ignored)', () => {
      const s = govRegistrationFromDocs([{ documentType: 'GST_CERTIFICATE', metadata: { govRegistrationNumber: 'NOPE' } }], '19ABCDE1234F1Z5');
      expect(s.number).toBe('19ABCDE1234F1Z5');
      expect(s.name).toBeNull();
    });

    it('FSSAI row → metadata number, not GST', () => {
      const s = govRegistrationFromDocs(
        [{ documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' } }],
        null,
      );
      expect(s).toMatchObject({ type: 'GOVREG_FSSAI_LICENSE', label: 'FSSAI License', number: '12345678901234', name: null, isGst: false, invoiceGstinSource: 'NONE' });
    });

    it('Others → name + optional number; label carries the name', () => {
      const s = govRegistrationFromDocs([{ documentType: 'GOVREG_OTHER', metadata: { govRegistrationName: 'Panchayat NOC' } }], null);
      expect(s).toMatchObject({ type: 'GOVREG_OTHER', label: 'Others — Panchayat NOC', number: null, name: 'Panchayat NOC' });
    });

    it('newest registration doc wins (by createdAt, any input order)', () => {
      const s = govRegistrationFromDocs(
        [
          { documentType: 'GOVREG_TRADE_LICENSE', metadata: { govRegistrationNumber: 'NEW' }, createdAt: at(1_000) },
          { documentType: 'GST_CERTIFICATE', createdAt: at(60_000) },
          { documentType: 'SELFIE', createdAt: at(0) },
        ],
        '19ABCDE1234F1Z5',
      );
      expect(s.type).toBe('GOVREG_TRADE_LICENSE');
      expect(s.number).toBe('NEW');
      const iso = govRegistrationFromDocs(
        [
          { documentType: 'GST_CERTIFICATE', createdAt: at(0).toISOString() },
          { documentType: 'GOVREG_TRADE_LICENSE', createdAt: at(5_000).toISOString() },
        ],
        '19ABCDE1234F1Z5',
      );
      expect(iso.type).toBe('GST_CERTIFICATE');
    });

    it('opts pass through; non-object metadata tolerated', () => {
      const s = govRegistrationFromDocs([{ documentType: 'GOVREG_UDYAM_CERTIFICATE', metadata: 'junk' }], null, {
        inherited: true,
        invoiceGstinSource: 'GROUP',
      });
      expect(s).toMatchObject({ number: null, inherited: true, invoiceGstinSource: 'GROUP' });
    });
  });
});
