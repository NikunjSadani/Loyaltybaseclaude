// @vitest-environment node
/// <reference types="vitest/globals" />
/**
 * Government Registration Document — review-screen helpers (KYC-GOV-REGISTRATION-DESIGN.md §8.2, §14-4) + the re-KYC
 * badge expansion (`flaggedDocTypes`). Pure — no DOM.
 */
import { describe, it, expect } from 'vitest';
import {
  govRegFieldLabel,
  govRegHasOwnGstin,
  govRegRegistrationControl,
  govRegSubline,
  parseGovRegistration,
  isUnassumedGifsy,
  readUnassumedGifsy,
  type GovRegistrationView,
} from '../kyc-doc-label';
import { flaggedDocTypes, flaggedLabels } from '../rekyc-fields';

const fssai: GovRegistrationView = {
  type: 'GOVREG_FSSAI_LICENSE', label: 'FSSAI License', number: '12345678901234', name: null, isGst: false,
  inherited: false, invoiceGstinSource: 'NONE',
};
const gst: GovRegistrationView = {
  type: 'GST_CERTIFICATE', label: 'GST Certificate', number: '27ABCDE1234F1ZK', name: null, isGst: true,
  inherited: false, invoiceGstinSource: 'OWN',
};
const legacy: GovRegistrationView = {
  type: null, label: null, number: null, name: null, isGst: false, inherited: false, invoiceGstinSource: 'NONE',
};

describe('GRV — Government Registration Document review helpers', () => {
  it('GRV1: no summary (flag OFF) → every label is the caller fallback', () => {
    expect(govRegFieldLabel('GST_DOCUMENT', null, 'GST Document')).toBe('GST Document');
    expect(govRegFieldLabel('GST_VALIDATION', undefined, 'GST Validation')).toBe('GST Validation');
    expect(govRegSubline(null)).toBeNull();
    expect(govRegRegistrationControl(null)).toBe('EDITABLE');
    expect(parseGovRegistration(undefined)).toBeNull();
    expect(parseGovRegistration(null)).toBeNull();
    expect(parseGovRegistration('x')).toBeNull();
  });

  it('GRV2: GST_DOCUMENT → "Government Registration Document"; GST_VALIDATION → "PAN Check" unless a GST Certificate', () => {
    expect(govRegFieldLabel('GST_DOCUMENT', fssai, 'GST Document')).toBe('Government Registration Document');
    expect(govRegFieldLabel('GST_DOCUMENT', gst, 'GST Document')).toBe('Government Registration Document');
    expect(govRegFieldLabel('GST_VALIDATION', fssai, 'GST Validation')).toBe('PAN Check');
    expect(govRegFieldLabel('GST_VALIDATION', legacy, 'GST Validation')).toBe('PAN Check'); // legacy type null
    expect(govRegFieldLabel('GST_VALIDATION', gst, 'GST Validation')).toBe('GST Validation');
    expect(govRegFieldLabel('PAYMENT', fssai, 'Payment (Bank/UPI)')).toBe('Payment (Bank/UPI)');
  });

  it('GRV3: subline = "label · number"; Others without a number = label only; legacy = null', () => {
    expect(govRegSubline(fssai)).toBe('FSSAI License · 12345678901234');
    expect(govRegSubline({ ...fssai, type: 'GOVREG_OTHER', label: 'Others — NOC', number: null, name: 'NOC' })).toBe('Others — NOC');
    expect(govRegSubline({ ...fssai, type: 'GOVREG_OTHER', label: 'Others — NOC', number: 'N-1', name: 'NOC' })).toBe('Others — NOC · N-1');
    expect(govRegSubline({ ...fssai, label: null })).toBe('FSSAI License · 12345678901234'); // label fallback
    expect(govRegSubline(legacy)).toBeNull();
  });

  it('GRV4: registration-type control — editable whenever the own GSTIN is present; locked Unregistered for non-GST non-group; GROUP note', () => {
    expect(govRegRegistrationControl(gst)).toBe('EDITABLE');
    expect(govRegRegistrationControl({ ...gst, number: '****1ZK1' })).toBe('EDITABLE'); // masked still counts
    expect(govRegRegistrationControl(fssai)).toBe('REQUIRES_UNREGISTERED');
    expect(govRegRegistrationControl(legacy)).toBe('REQUIRES_UNREGISTERED');
    expect(govRegRegistrationControl({ ...fssai, invoiceGstinSource: 'GROUP' })).toBe('GROUP');
    // GST type but no GSTIN (SO Declaration) → the server accepts only Unregistered.
    expect(govRegRegistrationControl({ ...gst, number: null, invoiceGstinSource: 'NONE' })).toBe('REQUIRES_UNREGISTERED');
    expect(govRegHasOwnGstin(gst)).toBe(true);
    expect(govRegHasOwnGstin(fssai)).toBe(false);
  });

  it('GRV5: parseGovRegistration normalises unknown values defensively', () => {
    expect(parseGovRegistration({ type: 'BOGUS', isGst: 'yes', invoiceGstinSource: 'X' })).toEqual({
      type: null, label: null, number: null, name: null, isGst: false, inherited: false, invoiceGstinSource: 'NONE',
    });
    expect(parseGovRegistration({ ...fssai, invoiceGstinSource: 'GROUP', inherited: true })).toEqual({
      ...fssai, invoiceGstinSource: 'GROUP', inherited: true,
    });
  });
});

describe('GRV — re-KYC badge expansion (flaggedDocTypes)', () => {
  it('GRV6: gstCertificate flagged → all six registration types are badged (a flagged FSSAI doc shows Re-KYC)', () => {
    const t = flaggedDocTypes({ gstCertificate: true });
    expect([...t].sort()).toEqual([
      'GOVREG_FSSAI_LICENSE', 'GOVREG_OTHER', 'GOVREG_SHOP_ESTABLISHMENT', 'GOVREG_TRADE_LICENSE',
      'GOVREG_UDYAM_CERTIFICATE', 'GST_CERTIFICATE',
    ]);
    expect(t).not.toContain('SHOP_ESTABLISHMENT');
  });

  it('GRV7: other flags unchanged (address proof stays SHOP_ESTABLISHMENT only)', () => {
    expect(flaggedDocTypes({ addressProof: true })).toEqual(['SHOP_ESTABLISHMENT']);
    expect(flaggedDocTypes({ storeBoardPhoto: true, mobileNumber: true })).toEqual(['STORE_BOARD_PHOTO']);
    expect(flaggedDocTypes({})).toEqual([]);
  });
});

describe('GRV — re-KYC labels (flaggedLabels)', () => {
  it('GRV8: govReg ON → gstCertificate reads "Government Registration Document"; OFF / omitted → unchanged', () => {
    const flags = { gstCertificate: true, panNumber: true };
    expect(flaggedLabels(flags, { govReg: true })).toEqual(['PAN Number', 'Government Registration Document']);
    expect(flaggedLabels(flags, { govReg: false })).toEqual(['PAN Number', 'GST Certificate']);
    expect(flaggedLabels(flags)).toEqual(['PAN Number', 'GST Certificate']);
    expect(flaggedLabels({ addressProof: true }, { govReg: true })).toEqual(['Shop & Establishment Proof']);
  });
});

describe('GRV — un-assumed GIFSY detection', () => {
  it('GRV9: GIFSY roles without an assumed brand are un-assumed; anything else is not; storage errors → false', () => {
    expect(isUnassumedGifsy({ role: 'GIFSY_ADMIN' }, null)).toBe(true);
    expect(isUnassumedGifsy({ role: 'GIFSY_STAFF' }, null)).toBe(true);
    expect(isUnassumedGifsy({ role: 'GIFSY_ADMIN' }, 'Bajaj')).toBe(false);
    expect(isUnassumedGifsy({ role: 'CLIENT_ADMIN' }, null)).toBe(false);
    expect(isUnassumedGifsy(null, null)).toBe(false);
    expect(readUnassumedGifsy(() => { throw new Error('blocked'); }, () => null)).toBe(false);
  });
});
