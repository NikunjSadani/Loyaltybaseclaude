import { allowedDocTypes, substockistPanCardOpen } from './rekyc-fields';

/**
 * Sub-Stockist KYC (platform/docs/plans/SUBSTOCKIST-KYC.md §4 S8): on a field-flagged re-KYC the PAN card upload is
 * allowed whenever the policy's document rule could require one; STANDARD is unchanged.
 */
describe('allowedDocTypes — Sub-Stockist PAN card', () => {
  const onFileWithPan = ['SELFIE', 'GST_CERTIFICATE', 'PAN_CARD', 'STORE_BOARD_PHOTO'];
  const onFileNoPan = ['SELFIE', 'GST_CERTIFICATE', 'STORE_BOARD_PHOTO'];

  it.each([['gstNumber'], ['panNumber'], ['gstCertificate']])('opens PAN_CARD when %s is flagged (even with one on file)', (k) => {
    const flags = { [k]: true };
    expect(allowedDocTypes(flags, onFileWithPan, { substockistPolicy: true })!.has('PAN_CARD')).toBe(true);
  });

  it('opens PAN_CARD when none is on file, whatever is flagged', () => {
    expect(allowedDocTypes({ bankName: true }, onFileNoPan, { substockistPolicy: true })!.has('PAN_CARD')).toBe(true);
  });

  it('keeps PAN_CARD locked when unrelated fields are flagged and one is on file', () => {
    expect(allowedDocTypes({ bankName: true }, onFileWithPan, { substockistPolicy: true })!.has('PAN_CARD')).toBe(false);
  });

  it('unknown on-file list → only the GST/PAN-side flags open it', () => {
    expect(substockistPanCardOpen({ ownerPhoto: true }, null, { substockistPolicy: true })).toBe(false);
    expect(substockistPanCardOpen({ gstNumber: true }, null, { substockistPolicy: true })).toBe(true);
  });

  it('STANDARD (flag absent / false) is unchanged: never PAN_CARD', () => {
    for (const ctx of [undefined, {}, { substockistPolicy: false }]) {
      expect(allowedDocTypes({ gstNumber: true }, onFileNoPan, ctx)!.has('PAN_CARD')).toBe(false);
      expect(allowedDocTypes({ bankName: true }, onFileNoPan, ctx)!.has('PAN_CARD')).toBe(false);
    }
    // Exactly the same set as before for STANDARD.
    expect([...allowedDocTypes({ gstNumber: true }, onFileNoPan, { substockistPolicy: false })!].sort())
      .toEqual([...allowedDocTypes({ gstNumber: true }, onFileNoPan)!].sort());
  });

  it('no field flags (first-time / blanket) → null as before (everything allowed)', () => {
    expect(allowedDocTypes(null, onFileNoPan, { substockistPolicy: true })).toBeNull();
    expect(allowedDocTypes({}, onFileNoPan, { substockistPolicy: true })).toBeNull();
  });
});

describe('allowedDocTypes — Sub-Stockist GST certificate (audit F2)', () => {
  const onFile = ['SELFIE', 'GST_CERTIFICATE', 'PAN_CARD'];
  it('a flagged GSTIN opens the GST certificate upload (a changed GSTIN needs its own certificate)', () => {
    expect(allowedDocTypes({ gstNumber: true }, onFile, { substockistPolicy: true })!.has('GST_CERTIFICATE')).toBe(true);
  });
  it('an unrelated flag keeps it locked (carried)', () => {
    expect(allowedDocTypes({ bankName: true }, onFile, { substockistPolicy: true })!.has('GST_CERTIFICATE')).toBe(false);
  });
  it('STANDARD is unchanged (a flagged GSTIN alone does not open the certificate)', () => {
    expect(allowedDocTypes({ gstNumber: true }, onFile)!.has('GST_CERTIFICATE')).toBe(false);
  });
});
