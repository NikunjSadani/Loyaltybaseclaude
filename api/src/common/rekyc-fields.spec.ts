import {
  hasReKycFlags,
  flaggedDtoFields,
  allowedDocTypes,
  applyReKycTextLock,
  isDocSlotMissingOnFile,
  isTextMissingOnFile,
  isNotOnFileRuleInScope,
  isPayoutGroupOpen,
  isReKycFlagSet,
  flaggedKeys,
  notOnFileDocTypes,
  notOnFileScope,
  reKycTextIssues,
  textIssueOnFile,
  withPayoutNotOnFile,
} from './rekyc-fields';
import { isPayoutFieldEditable } from './payout-rail.helper';

describe('withPayoutNotOnFile — nothing on file ⇒ payment opens (owner 2027-01-01)', () => {
  const mobileOnly = { mobileNumber: true, remarks: 'r' };

  it('mobile-only flags + NO payout on file → payment group open: every payout field editable, cheque slot allowed', () => {
    const eff = withPayoutNotOnFile(mobileOnly, true);
    expect(isPayoutGroupOpen(eff)).toBe(true);
    for (const f of ['upiId', 'accountNumber', 'ifscCode', 'bankName', 'accountHolderName'] as const) {
      expect(isPayoutFieldEditable(f, false, eff)).toBe(true);
    }
    expect(isReKycFlagSet(eff, 'cancelledCheque')).toBe(true); // via the group
    expect((eff as Record<string, unknown>).cancelledCheque).toBeUndefined(); // not flagged itself → prior cheque kept
    expect(allowedDocTypes(eff, [])?.has('CANCELLED_CHEQUE')).toBe(true);
    expect(isReKycFlagSet(eff, 'mobileNumber')).toBe(true);
    expect((eff as Record<string, unknown>).remarks).toBe('r');
    expect(mobileOnly).toEqual({ mobileNumber: true, remarks: 'r' }); // input never mutated
  });

  it('payout ON FILE → unchanged (payment stays locked on a mobile-only re-KYC)', () => {
    const eff = withPayoutNotOnFile(mobileOnly, false);
    expect(eff).toBe(mobileOnly);
    expect(isPayoutFieldEditable('accountNumber', false, eff)).toBe(false);
    expect(isPayoutFieldEditable('upiId', false, eff)).toBe(false);
    expect(allowedDocTypes(eff, ['CANCELLED_CHEQUE'])?.has('CANCELLED_CHEQUE')).toBe(false);
  });

  it('blanket re-KYC (no field flags) / null / group already open → returned as-is', () => {
    expect(withPayoutNotOnFile(null, true)).toBeNull();
    const blanket = { remarks: 'x' };
    expect(withPayoutNotOnFile(blanket, true)).toBe(blanket);
    const grp = { upiId: true };
    expect(withPayoutNotOnFile(grp, true)).toBe(grp);
  });
});

describe('hasReKycFlags', () => {
  it('true when at least one field boolean is set', () => {
    expect(hasReKycFlags({ mobileNumber: true })).toBe(true);
    expect(hasReKycFlags({ gstCertificate: true, remarks: 'redo it' })).toBe(true);
  });

  it('false for blanket re-KYC (all-false keys) — no SPECIFIC field flagged', () => {
    expect(hasReKycFlags({ mobileNumber: false, remarks: '' })).toBe(false);
  });

  it('false for empty / null / undefined', () => {
    expect(hasReKycFlags({})).toBe(false);
    expect(hasReKycFlags(null)).toBe(false);
    expect(hasReKycFlags(undefined)).toBe(false);
  });
});

describe('flaggedDtoFields', () => {
  it('maps flag keys to their dtoField names (text fields only)', () => {
    expect(flaggedDtoFields({ mobileNumber: true, streetAddress: true })).toEqual(
      expect.arrayContaining(['mobile', 'address']),
    );
  });

  it('excludes document-only flags (no dtoField)', () => {
    expect(flaggedDtoFields({ gstCertificate: true })).toEqual([]);
  });
});

describe('allowedDocTypes', () => {
  it('returns null when no field flags (all docs allowed)', () => {
    expect(allowedDocTypes(null)).toBeNull();
    expect(allowedDocTypes({})).toBeNull();
    expect(allowedDocTypes({ mobileNumber: false })).toBeNull();
  });

  it('returns only the flagged document types', () => {
    const set = allowedDocTypes({ gstCertificate: true, ownerPhoto: true });
    expect(set).not.toBeNull();
    expect(set!.has('GST_CERTIFICATE')).toBe(true);
    expect(set!.has('SELFIE')).toBe(true);
    expect(set!.has('CANCELLED_CHEQUE')).toBe(false);
  });

  it('gstCertificate flagged → ALL six Government Registration Document types (GST + 5 GOVREG_*)', () => {
    const set = allowedDocTypes({ gstCertificate: true })!;
    expect([...set].sort()).toEqual(
      [
        'GST_CERTIFICATE',
        'GOVREG_FSSAI_LICENSE',
        'GOVREG_TRADE_LICENSE',
        'GOVREG_SHOP_ESTABLISHMENT',
        'GOVREG_UDYAM_CERTIFICATE',
        'GOVREG_OTHER',
      ].sort(),
    );
    // the address-proof SHOP_ESTABLISHMENT is NOT the registration GOVREG_SHOP_ESTABLISHMENT
    expect(set.has('SHOP_ESTABLISHMENT')).toBe(false);
  });

  it('gstCertificate NOT flagged → no GOVREG_* allowed (they are carried forward)', () => {
    const set = allowedDocTypes({ addressProof: true })!;
    expect([...set]).toEqual(['SHOP_ESTABLISHMENT']);
    expect(set.has('GOVREG_FSSAI_LICENSE')).toBe(false);
    expect(set.has('GOVREG_SHOP_ESTABLISHMENT')).toBe(false);
  });

  it('a text-only flag yields an EMPTY set (no doc types allowed → all docs skipped)', () => {
    const set = allowedDocTypes({ mobileNumber: true });
    expect(set).not.toBeNull();
    expect(set!.size).toBe(0);
  });
});

describe('applyReKycTextLock', () => {
  const stored = {
    partnerName: 'Old Owner',
    mobile: '9820100001',
    gstNumber: '27ABCDE1234F1ZK',
    address: '12 SV Road',
    city: 'Mumbai',
  };

  it('passes incoming through untouched when there are no field flags', () => {
    const incoming = { partnerName: 'New Owner', mobile: '9000000000' };
    const res = applyReKycTextLock(null, incoming, stored);
    expect(res.effective).toEqual(incoming);
    expect(res.blocked).toEqual([]);
  });

  it('accepts a change to a FLAGGED field', () => {
    const incoming = { partnerName: 'New Owner', mobile: '9820100001', gstNumber: '27ABCDE1234F1ZK' };
    // only ownerName (partnerName) is flagged → its change is kept.
    const res = applyReKycTextLock({ ownerName: true }, incoming, stored);
    expect(res.effective.partnerName).toBe('New Owner');
    expect(res.blocked).toEqual([]);
  });

  it('PINS a change to a NON-flagged field back to stored, and reports it as blocked', () => {
    // Only mobileNumber is flagged; the payload also tampers with partnerName (non-flagged).
    const incoming = { partnerName: 'Tampered', mobile: '9111111111' };
    const res = applyReKycTextLock({ mobileNumber: true }, incoming, stored);
    // flagged mobile change kept …
    expect(res.effective.mobile).toBe('9111111111');
    // … non-flagged partnerName pinned back to stored.
    expect(res.effective.partnerName).toBe('Old Owner');
    expect(res.blocked).toContain('partnerName');
  });

  it('does not report blocked when a non-flagged field matches stored (only formatting-identical)', () => {
    const incoming = { partnerName: 'Old Owner', mobile: '9111111111' };
    const res = applyReKycTextLock({ mobileNumber: true }, incoming, stored);
    expect(res.effective.partnerName).toBe('Old Owner');
    expect(res.blocked).not.toContain('partnerName');
  });

  it('normalises null/blank/whitespace on both sides (no false blocked)', () => {
    const res = applyReKycTextLock(
      { mobileNumber: true },
      { gstNumber: '  ', mobile: '9111111111' },
      { gstNumber: null as unknown as string, mobile: '9820100001' },
    );
    // '' vs null collapse → not blocked, pinned to stored (null).
    expect(res.blocked).not.toContain('gstNumber');
    expect(res.effective.gstNumber).toBeNull();
  });

  it('only pins fields the incoming payload actually carries', () => {
    const incoming = { mobile: '9111111111' }; // partnerName absent
    const res = applyReKycTextLock({ mobileNumber: true }, incoming, stored);
    expect('partnerName' in res.effective).toBe(false);
  });

  it('nothing valid on file: an unflagged REQUIRED text field with an empty / invalid stored value is EDITABLE', () => {
    // Imported-outlet shape: blank pincode + state, a 3-char address on file; only a bank field is flagged.
    const res = applyReKycTextLock(
      { bankName: true },
      { pincode: '411001', state: 'Maharashtra', address: '12 MG Road', city: 'Tampered City' },
      { pincode: '', state: null, address: 'abc', city: 'Pune' },
    );
    expect(res.effective.pincode).toBe('411001'); // empty on file → accepted
    expect(res.effective.state).toBe('Maharashtra'); // null on file → accepted
    expect(res.effective.address).toBe('12 MG Road'); // invalid (< 5) on file → accepted
    expect(res.effective.city).toBe('Pune'); // VALID on file → still pinned
    expect(res.blocked).toEqual(['city']);
  });

  it('nothing on file never unlocks payout / GST / PAN (not in the required-text rule); an EMPTY mobile opens', () => {
    const res = applyReKycTextLock(
      { ownerName: true },
      { mobile: '9111111111', gstNumber: '27ABCDE1234F1ZK', accountNumber: '999', panNumber: 'ABCDE1234F' },
      { mobile: '', gstNumber: '', accountNumber: '', panNumber: '' },
    );
    // 2026-12-16: an EMPTY stored mobile has nothing to pin — pinning it deadlocked the wizard (blank + locked +
    // required) and the consent OTP could never match. A STORED mobile stays pinned (see reKycTextIssues specs).
    expect(res.effective.mobile).toBe('9111111111');
    expect(res.effective.gstNumber).toBe('');
    expect(res.effective.accountNumber).toBe('');
    expect(res.effective.panNumber).toBe('');
  });
});

describe('isTextMissingOnFile (mirrors the CreateKycDto rules)', () => {
  it('flags empty / invalid required values only', () => {
    expect(isTextMissingOnFile('pincode', '')).toBe(true);
    expect(isTextMissingOnFile('pincode', '41100')).toBe(true);
    // judged like the DTO (raw value, which the wizard re-sends) AND trimmed — padded junk is INVALID
    expect(isTextMissingOnFile('pincode', ' 411001 ')).toBe(true);
    expect(isTextMissingOnFile('pincode', '411001')).toBe(false);
    expect(isTextMissingOnFile('address', '      ')).toBe(true);
    expect(isTextMissingOnFile('address', 'abcd')).toBe(true);
    expect(isTextMissingOnFile('address', '12 MG Road')).toBe(false);
    expect(isTextMissingOnFile('partnerName', 'A')).toBe(true);
    expect(isTextMissingOnFile('city', null)).toBe(true);
    expect(isTextMissingOnFile('state', 'MH')).toBe(false);
    expect(isTextMissingOnFile('mobile', '')).toBe(false); // not in the rule
    expect(isTextMissingOnFile('gstNumber', '')).toBe(false);
  });
});

describe('allowedDocTypes — nothing on file (imported outlets)', () => {
  const ALL_SIX = [
    'GST_CERTIFICATE',
    'GOVREG_FSSAI_LICENSE',
    'GOVREG_TRADE_LICENSE',
    'GOVREG_SHOP_ESTABLISHMENT',
    'GOVREG_UDYAM_CERTIFICATE',
    'GOVREG_OTHER',
  ];

  it('bank-only flags on an imported outlet: every document slot with nothing on file becomes allowed', () => {
    // Imported shape: GST certificate + store board photo on file; NO selfie / address proof / cheque / self-decl.
    const set = allowedDocTypes(
      { bankName: true, accountHolderName: true, accountNumber: true, ifscCode: true, upiId: true },
      ['GST_CERTIFICATE', 'STORE_BOARD_PHOTO', 'SIGNATURE'],
      { bankRailReachable: true },
    )!;
    expect(set.has('SELFIE')).toBe(true);
    expect(set.has('SHOP_ESTABLISHMENT')).toBe(true);
    expect(set.has('CANCELLED_CHEQUE')).toBe(true);
    expect(set.has('SELF_DECLARATION')).toBe(true);
    // ON file + unflagged → still LOCKED (carried forward, never overwritten)
    expect(set.has('GST_CERTIFICATE')).toBe(false);
    expect(set.has('STORE_BOARD_PHOTO')).toBe(false);
  });

  it('a flagged slot stays allowed whether or not it is on file', () => {
    const set = allowedDocTypes({ ownerPhoto: true }, ['SELFIE', 'SHOP_ESTABLISHMENT', 'CANCELLED_CHEQUE', 'GST_CERTIFICATE', 'STORE_BOARD_PHOTO', 'SELF_DECLARATION'])!;
    expect([...set]).toEqual(['SELFIE']);
  });

  it('no GST / registration document on file (GST/PAN flagged) → all six registration types allowed; any one on file → none', () => {
    const missing = allowedDocTypes({ ownerPhoto: true, panNumber: true }, ['SELFIE'])!;
    for (const t of ALL_SIX) expect(missing.has(t)).toBe(true);
    const fssaiOnFile = allowedDocTypes({ ownerPhoto: true, panNumber: true }, ['GOVREG_FSSAI_LICENSE'])!;
    for (const t of ALL_SIX) expect(fssaiOnFile.has(t)).toBe(false);
  });

  it('Option A (owner 2026-12-07): owner-photo-only flags → a missing registration doc / cheque is NOT opened; photos/address still are', () => {
    const set = allowedDocTypes({ ownerPhoto: true }, [], { bankRailReachable: true })!;
    expect(set.has('GST_CERTIFICATE')).toBe(false);
    expect(set.has('CANCELLED_CHEQUE')).toBe(false);
    expect(set.has('SHOP_ESTABLISHMENT')).toBe(true);
    expect(set.has('STORE_BOARD_PHOTO')).toBe(true);
    expect(set.has('SELF_DECLARATION')).toBe(true);
  });

  it('Option A: UPI-only flags + reachable bank rail → a missing cheque IS opened ("bank account details" = bank OR UPI)', () => {
    expect(allowedDocTypes({ upiId: true }, [], { bankRailReachable: true })!.has('CANCELLED_CHEQUE')).toBe(true);
  });

  it('Option A: GST-number-only flags → a missing registration doc IS opened', () => {
    expect(allowedDocTypes({ gstNumber: true }, [])!.has('GST_CERTIFICATE')).toBe(true);
  });

  it('no on-file list given → the strict flag-only behaviour (unchanged)', () => {
    expect([...allowedDocTypes({ ownerPhoto: true })!]).toEqual(['SELFIE']);
    expect(allowedDocTypes({ mobileNumber: true })!.size).toBe(0);
  });

  it('no flags → null (all documents allowed) regardless of what is on file', () => {
    expect(allowedDocTypes(null, [])).toBeNull();
  });

  it('payment group: any payout flag opens the cheque slot (flagged by the group); without one it stays shut', () => {
    expect(allowedDocTypes({ upiId: true }, ['SELFIE'], { bankRailReachable: false })!.has('CANCELLED_CHEQUE')).toBe(true);
    expect(allowedDocTypes({ ifscCode: true }, ['CANCELLED_CHEQUE'])!.has('CANCELLED_CHEQUE')).toBe(true);
    expect(allowedDocTypes({ ownerPhoto: true }, ['SELFIE'], { bankRailReachable: true })!.has('CANCELLED_CHEQUE')).toBe(false);
  });

  it('notOnFileDocTypes = only the slots OPENED by the rule (never a flagged — or group-flagged — one)', () => {
    const opened = notOnFileDocTypes({ ownerPhoto: true, addressProof: true, bankName: true }, ['STORE_BOARD_PHOTO', 'GST_CERTIFICATE'], { bankRailReachable: true });
    expect([...opened].sort()).toEqual(['SELF_DECLARATION']); // cheque is group-flagged, not "opened"
  });

  it('PAYMENT GROUP (owner 2026-12-07): any one payout flag → every payout key is flagged (flaggedKeys / isReKycFlagSet)', () => {
    expect(flaggedKeys({ upiId: true }).sort()).toEqual(
      ['accountHolderName', 'accountNumber', 'bankName', 'cancelledCheque', 'ifscCode', 'upiId'].sort(),
    );
    expect(flaggedKeys({ cancelledCheque: true })).toContain('upiId');
    expect(isReKycFlagSet({ ifscCode: true }, 'upiId')).toBe(true);
    expect(isReKycFlagSet({ ownerPhoto: true }, 'upiId')).toBe(false);
    expect(isPayoutGroupOpen({ ownerPhoto: true })).toBe(false);
    expect(flaggedDtoFields({ upiId: true }).sort()).toEqual(['accountHolderName', 'accountNumber', 'bankName', 'ifscCode', 'upiId']);
  });

  it('PAYMENT GROUP text lock: one payout flag → ALL payout fields accepted; no payout flag → all pinned', () => {
    const stored = { bankName: 'HDFC', accountHolderName: 'S', accountNumber: '1', ifscCode: 'HDFC0001234', upiId: 'a@b' };
    const incoming = { bankName: 'SBI', accountHolderName: 'T', accountNumber: '2', ifscCode: 'SBIN0001234', upiId: 'c@d' };
    expect(applyReKycTextLock({ upiId: true }, incoming, stored).effective).toEqual(incoming);
    const pinned = applyReKycTextLock({ ownerPhoto: true }, incoming, stored);
    expect(pinned.effective).toEqual(stored);
    expect(pinned.blocked.sort()).toEqual(['accountHolderName', 'accountNumber', 'bankName', 'ifscCode', 'upiId']);
  });

  it('⚖️ scope switch: Option A ACTIVE (owner 2026-12-07) — cheque on payout (bank OR UPI) flags, registration doc on GST/PAN flags', () => {
    expect(notOnFileScope()).toBe('WHEN_RELATED_FIELDS_FLAGGED');
    expect(isNotOnFileRuleInScope('cancelledCheque', { ownerPhoto: true })).toBe(false);
    expect(isNotOnFileRuleInScope('cancelledCheque', { accountNumber: true })).toBe(true);
    expect(isNotOnFileRuleInScope('cancelledCheque', { upiId: true })).toBe(true);
    expect(isNotOnFileRuleInScope('gstCertificate', { ownerPhoto: true })).toBe(false);
    expect(isNotOnFileRuleInScope('gstCertificate', { panNumber: true })).toBe(true);
    expect(isNotOnFileRuleInScope('gstCertificate', { gstNumber: true })).toBe(true);
    expect(isNotOnFileRuleInScope('ownerPhoto', { bankName: true })).toBe(true); // photos / address always open
    expect(isNotOnFileRuleInScope('cancelledCheque', { ownerPhoto: true }, 'ALWAYS')).toBe(true); // the old scope
  });

  it('textIssueOnFile / reKycTextIssues: MISSING vs INVALID, unflagged required fields only', () => {
    expect(textIssueOnFile('pincode', null)).toBe('MISSING');
    expect(textIssueOnFile('pincode', '   ')).toBe('MISSING');
    expect(textIssueOnFile('pincode', '4110')).toBe('INVALID');
    expect(textIssueOnFile('mobile', '')).toBeNull();
    expect(
      reKycTextIssues({ bankName: true, pincode: true }, { partnerName: 'A', address: '12 MG Road', city: '', state: 'MH', pincode: '' }),
    ).toEqual({ partnerName: 'INVALID', city: 'MISSING' }); // pincode flagged → not an "on file" issue
    expect(reKycTextIssues(null, { city: '' })).toEqual({});
  });

  it('reKycTextIssues: an EMPTY stored mobile is MISSING (never blank + locked + required); a stored one is never judged', () => {
    const ok = { partnerName: 'Ravi', address: '12 MG Road', city: 'Pune', state: 'MH', pincode: '411001' };
    expect(reKycTextIssues({ streetAddress: true }, { ...ok, mobile: null })).toEqual({ mobile: 'MISSING' });
    expect(reKycTextIssues({ streetAddress: true }, { ...ok, mobile: '  ' })).toEqual({ mobile: 'MISSING' });
    expect(reKycTextIssues({ streetAddress: true }, { ...ok, mobile: '+91 98' })).toEqual({}); // never format-judged
    expect(reKycTextIssues({ mobileNumber: true }, { ...ok, mobile: null })).toEqual({}); // flagged → not "on file"
    expect(reKycTextIssues({ streetAddress: true }, ok)).toEqual({}); // key not passed → not judged
  });

  it('applyReKycTextLock: an EMPTY stored mobile is OPENED (incoming kept), a stored one stays pinned', () => {
    const stored = { partnerName: 'Ravi', address: '12 MG Road', city: 'Pune', state: 'MH', pincode: '411001' };
    const opened = applyReKycTextLock({ streetAddress: true }, { mobile: '9876543210' }, { ...stored, mobile: null });
    expect(opened.effective.mobile).toBe('9876543210');
    expect(opened.opened).toContain('mobile');
    const pinned = applyReKycTextLock({ streetAddress: true }, { mobile: '9876543210' }, { ...stored, mobile: '9000000001' });
    expect(pinned.effective.mobile).toBe('9000000001');
    expect(pinned.blocked).toContain('mobile');
  });

  it('isDocSlotMissingOnFile: per-slot rule', () => {
    expect(isDocSlotMissingOnFile('ownerPhoto', [])).toBe(true);
    expect(isDocSlotMissingOnFile('ownerPhoto', ['SELFIE'])).toBe(false);
    expect(isDocSlotMissingOnFile('gstCertificate', ['GOVREG_UDYAM_CERTIFICATE'])).toBe(false);
    expect(isDocSlotMissingOnFile('pincode', [])).toBe(false); // a text flag never counts as a doc slot
  });
});
