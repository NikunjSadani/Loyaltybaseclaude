// @vitest-environment node
/// <reference types="vitest/globals" />
import { describe, it, expect } from 'vitest';
import { govRegDocNumber, kycDocDisplayLabel, metadataLabel } from '../kyc-doc-label';

const base = (t: string) => t.replace(/_/g, ' ');

describe('KDL — KYC document display label', () => {
  it('KDL1: non-OTHER types keep the base label even when metadata.label exists', () => {
    expect(kycDocDisplayLabel({ documentType: 'PAN_CARD', metadata: { label: 'X' } }, base)).toBe('PAN CARD');
  });

  it('KDL2: OTHER with a non-blank metadata.label shows it (trimmed)', () => {
    expect(kycDocDisplayLabel({ documentType: 'OTHER', metadata: { label: '  Voter ID card ' } }, base))
      .toBe('Voter ID card');
  });

  it('KDL3: OTHER WITHOUT a usable metadata.label renders exactly the base label (existing tenants unchanged)', () => {
    for (const metadata of [undefined, null, {}, { label: '' }, { label: '   ' }, { label: 42 }, ['label'], 'label']) {
      expect(kycDocDisplayLabel({ documentType: 'OTHER', metadata }, base)).toBe('OTHER');
    }
  });

  it('KDL4: fileName is never used as a label', () => {
    const doc = { documentType: 'OTHER', fileName: 'Counter photo.jpg' } as { documentType: string; fileName: string };
    expect(kycDocDisplayLabel(doc, base)).toBe('OTHER');
  });

  it('KDL6: the five GOVREG_* types get their Government Registration labels (Others shows its name)', () => {
    expect(kycDocDisplayLabel({ documentType: 'GOVREG_FSSAI_LICENSE' }, base)).toBe('FSSAI License');
    expect(kycDocDisplayLabel({ documentType: 'GOVREG_TRADE_LICENSE' }, base)).toBe('Trade License');
    expect(kycDocDisplayLabel({ documentType: 'GOVREG_SHOP_ESTABLISHMENT' }, base)).toBe('Shop & Establishment');
    expect(kycDocDisplayLabel({ documentType: 'GOVREG_UDYAM_CERTIFICATE' }, base)).toBe('Udyam Certificate');
    expect(kycDocDisplayLabel({ documentType: 'GOVREG_OTHER' }, base)).toBe('Others');
    expect(
      kycDocDisplayLabel({ documentType: 'GOVREG_OTHER', metadata: { govRegistrationName: ' Pollution NOC ' } }, base),
    ).toBe('Others — Pollution NOC');
    // GST + the address-proof SHOP_ESTABLISHMENT keep the page's base label (flag-OFF rendering unchanged)
    expect(kycDocDisplayLabel({ documentType: 'GST_CERTIFICATE' }, base)).toBe('GST CERTIFICATE');
    expect(kycDocDisplayLabel({ documentType: 'SHOP_ESTABLISHMENT' }, base)).toBe('SHOP ESTABLISHMENT');
  });

  it('KDL7: govRegDocNumber reads the metadata number only on GOVREG_* rows', () => {
    expect(govRegDocNumber({ documentType: 'GOVREG_FSSAI_LICENSE', metadata: { govRegistrationNumber: '12345678901234' } }))
      .toBe('12345678901234');
    expect(govRegDocNumber({ documentType: 'GST_CERTIFICATE', metadata: { govRegistrationNumber: 'X' } })).toBeNull();
    expect(govRegDocNumber({ documentType: 'GOVREG_OTHER', metadata: {} })).toBeNull();
  });

  it('KDL5: metadataLabel guards', () => {
    expect(metadataLabel({ label: ' A ' })).toBe('A');
    expect(metadataLabel({ label: ' ' })).toBeNull();
    expect(metadataLabel(null)).toBeNull();
  });
});
