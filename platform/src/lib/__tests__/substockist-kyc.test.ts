import { describe, it, expect } from 'vitest';
import {
  isSsGstClearUnregistered, isSubstockistPolicy, substockistDocRequirement, substockistEffectiveGstin, substockistNoGstin,
  substockistPanCardOpen,
} from '../substockist-kyc';

// Review F2: the wizard's "no GSTIN" is EXACTLY the server's (blank effective GSTIN; a locked GSTIN = the stored one).
describe('substockistEffectiveGstin / substockistNoGstin (review F2)', () => {
  const eff = (o: Partial<Parameters<typeof substockistEffectiveGstin>[0]>) =>
    substockistEffectiveGstin({ gstLocked: false, storedGstin: null, typedGstin: '', nonGstDocPicked: false, ...o });

  it('editable: the typed GSTIN, blank when a non-GST document is picked (what the wizard sends)', () => {
    expect(eff({ typedGstin: ' 27ABCDE1234F1ZK ' })).toBe('27ABCDE1234F1ZK');
    expect(eff({ typedGstin: '27ABCDE1234F1ZK', nonGstDocPicked: true })).toBe('');
    expect(substockistNoGstin(eff({ typedGstin: '' }))).toBe(true);
  });

  it('LOCKED: the stored GSTIN wins even with a non-GST document picked → NOT "no GSTIN" (server pins it)', () => {
    const v = eff({ gstLocked: true, storedGstin: '27ABCDE1234F1ZK', typedGstin: '', nonGstDocPicked: true });
    expect(v).toBe('27ABCDE1234F1ZK');
    expect(substockistNoGstin(v)).toBe(false);
    expect(substockistNoGstin(eff({ gstLocked: true, storedGstin: null, typedGstin: '27X' }))).toBe(true);
  });
});

// Review F5: the admin lock signal.
describe('isSsGstClearUnregistered (review F5)', () => {
  it('true only for a Sub-Stockist proposal that clears the GSTIN and stages UNREGISTERED', () => {
    const p = { gstNumber: null, gstRegistrationType: 'UNREGISTERED' };
    expect(isSsGstClearUnregistered('SUBSTOCKIST', p)).toBe(true);
    expect(isSsGstClearUnregistered('STANDARD', p)).toBe(false); // STANDARD control
    expect(isSsGstClearUnregistered('SUBSTOCKIST', { gstRegistrationType: 'UNREGISTERED' })).toBe(false); // no clear
    expect(isSsGstClearUnregistered('SUBSTOCKIST', { gstNumber: null })).toBe(false); // group GSTIN governs
    expect(isSsGstClearUnregistered('SUBSTOCKIST', null)).toBe(false);
  });
});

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
