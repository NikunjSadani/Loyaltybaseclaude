// @vitest-environment node
import { describe, it, expect } from 'vitest';
import * as fe from '@/lib/gov-registration';
// The server contract — the FE copy must never drift from it (KYC-GOV-REGISTRATION-DESIGN §4.1).
import * as api from '../../../../api/src/common/gov-registration';
import { normalizeFeatures, DEFAULT_FEATURES } from '@/lib/tenant-features';
import { BEHAVIOUR_FLAG_KEYS, BEHAVIOUR_FLAG_META, BEHAVIOUR_FLAG_DEFAULTS, isBehaviourFlagOn } from '@/lib/platform/behaviour-flags';

describe('gov-registration FE mirror ↔ api contract parity', () => {
  it('exports the same names', () => {
    expect(Object.keys(fe).sort()).toEqual(Object.keys(api).sort());
  });

  it('constant lists / labels / headers are identical', () => {
    expect(fe.GOV_REGISTRATION_FEATURE).toBe(api.GOV_REGISTRATION_FEATURE);
    expect([...fe.GOV_REG_DOC_TYPES]).toEqual([...api.GOV_REG_DOC_TYPES]);
    expect([...fe.GOV_REG_NON_GST_TYPES]).toEqual([...api.GOV_REG_NON_GST_TYPES]);
    expect([...fe.GOV_REG_NUMBER_REQUIRED]).toEqual([...api.GOV_REG_NUMBER_REQUIRED]);
    expect(fe.GOV_REG_LABELS).toEqual(api.GOV_REG_LABELS);
    expect(fe.GOV_REG_HEADING).toBe(api.GOV_REG_HEADING);
    expect(fe.GOV_REG_EXPORT_HEADERS).toEqual(api.GOV_REG_EXPORT_HEADERS);
    expect(fe.GOV_REG_FIELD_LABELS).toEqual(api.GOV_REG_FIELD_LABELS);
    expect(fe.GOV_REG_META_NUMBER).toBe(api.GOV_REG_META_NUMBER);
    expect(fe.GOV_REG_META_NAME).toBe(api.GOV_REG_META_NAME);
    expect([fe.GOV_REG_FREE_TEXT_MAX, fe.GOV_REG_NAME_MIN, fe.GOV_REG_NAME_MAX]).toEqual([
      api.GOV_REG_FREE_TEXT_MAX, api.GOV_REG_NAME_MIN, api.GOV_REG_NAME_MAX,
    ]);
    for (const k of ['PAN_REGEX', 'FSSAI_REGEX', 'UDYAM_REGEX'] as const) expect(fe[k].source).toBe(api[k].source);
  });

  it('the pure helpers behave identically on a shared sample', () => {
    const numbers = [null, '', '12345678901234', '1234567890123', '123456789012345', 'UDYAM-MH-01-1234567', 'X'.repeat(51), 'TL-1'];
    for (const t of fe.GOV_REG_DOC_TYPES) {
      for (const n of numbers) {
        for (const req of [true, false]) expect(fe.govRegNumberError(t, n, req)).toBe(api.govRegNumberError(t, n, req));
      }
      expect(fe.govRegDisplayLabel(t, 'Panchayat NOC')).toBe(api.govRegDisplayLabel(t, 'Panchayat NOC'));
    }
    for (const n of [null, 'a', 'ab', 'x'.repeat(81)]) expect(fe.govRegNameError(n, true)).toBe(api.govRegNameError(n, true));
    for (const v of [' udyam-mh-01-1234567 ', 'a  b', '', null]) expect(fe.normalizeGovRegNumber(v)).toBe(api.normalizeGovRegNumber(v));
    for (const v of ['12345678901234', '1234', '', null]) expect(fe.maskGovRegNumber(v)).toBe(api.maskGovRegNumber(v));
    const docs = [{ documentType: 'GOVREG_OTHER', metadata: { govRegistrationName: 'NOC', govRegistrationNumber: 'N1' } }];
    expect(fe.govRegistrationFromDocs(docs, null)).toEqual(api.govRegistrationFromDocs(docs, null));
    expect(fe.govRegistrationFromDocs([], '19ABCDE1234F1Z5')).toEqual(api.govRegistrationFromDocs([], '19ABCDE1234F1Z5'));
  });
});

describe('kycGovRegistrationDoc flag plumbing', () => {
  it('defaults OFF; normalizeFeatures reads only a real boolean', () => {
    expect(DEFAULT_FEATURES.kycGovRegistrationDoc).toBe(false);
    expect(normalizeFeatures({}).kycGovRegistrationDoc).toBe(false);
    expect(normalizeFeatures({ kycGovRegistrationDoc: true }).kycGovRegistrationDoc).toBe(true);
    expect(normalizeFeatures({ kycGovRegistrationDoc: 'true' }).kycGovRegistrationDoc).toBe(false);
  });

  it('is a console behaviour flag with confirmOn + confirmOff copy (decision 16)', () => {
    expect(BEHAVIOUR_FLAG_KEYS).toContain('kycGovRegistrationDoc');
    expect(BEHAVIOUR_FLAG_DEFAULTS.kycGovRegistrationDoc).toBe(false);
    const m = BEHAVIOUR_FLAG_META.kycGovRegistrationDoc;
    expect(m.label).toBe('Government Registration Document choice in KYC');
    expect(m.defaultOn).toBeUndefined();
    expect(m.confirmOn?.title).toBe('Turn on Government Registration Document choice?');
    expect(m.confirmOn?.points).toHaveLength(3);
    expect(m.confirmOn?.confirmLabel).toBe('Yes, turn on');
    expect(m.confirmOff?.title).toBe('Turn off Government Registration Document choice for {tenant}?');
    expect(m.confirmOff?.points).toHaveLength(3);
    expect(m.confirmOff?.confirmLabel).toBe('Yes, turn off');
    expect(isBehaviourFlagOn('kycGovRegistrationDoc', { kycGovRegistrationDoc: true })).toBe(true);
    expect(isBehaviourFlagOn('kycGovRegistrationDoc', {})).toBe(false);
  });
});
