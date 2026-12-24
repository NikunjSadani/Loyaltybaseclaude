import { describe, it, expect } from 'vitest';
import { isSubstockistPolicy, substockistDocRequirement, substockistPanCardOpen } from '../substockist-kyc';

describe('substockist-kyc helpers', () => {
  it('the policy value is SUBSTOCKIST', () => {
    expect(isSubstockistPolicy('SUBSTOCKIST')).toBe(true);
    expect(isSubstockistPolicy('STANDARD')).toBe(false);
    expect(isSubstockistPolicy('SUBSTOCKIST_ASM_DECLARATION')).toBe(false);
  });

  it('document requirement follows the GSTIN', () => {
    expect(substockistDocRequirement('')).toEqual({ gstCertificate: 'hidden', panCard: 'required' });
    expect(substockistDocRequirement('   ')).toEqual({ gstCertificate: 'hidden', panCard: 'required' });
    expect(substockistDocRequirement(null)).toEqual({ gstCertificate: 'hidden', panCard: 'required' });
    expect(substockistDocRequirement('27ABC')).toEqual({ gstCertificate: 'required', panCard: 'optional' });
  });

  it('PAN card slot on a re-KYC mirrors the server (substockistPanCardOpen)', () => {
    expect(substockistPanCardOpen(null, [])).toBe(true); // no field flags → open
    for (const k of ['gstNumber', 'panNumber', 'gstCertificate']) {
      expect(substockistPanCardOpen({ [k]: true }, ['PAN_CARD'])).toBe(true);
    }
    expect(substockistPanCardOpen({ bankName: true }, ['SELFIE'])).toBe(true); // nothing on file
    expect(substockistPanCardOpen({ bankName: true }, ['PAN_CARD'])).toBe(false); // on file, unrelated flag
    expect(substockistPanCardOpen({ ownerPhoto: true }, null)).toBe(false); // unknown on-file → flags only
  });
});
