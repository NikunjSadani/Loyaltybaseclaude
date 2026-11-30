import { checkOutletId, OUTLET_ID_PRESET, validateOutletIdFormat } from './outlet-id-format';

describe('validateOutletIdFormat (OQ-8, §2.3)', () => {
  it('accepts no format at all (no pattern, no bounds)', () => {
    expect(validateOutletIdFormat({})).toEqual([]);
  });
  it('accepts the old-app preset with matching samples', () => {
    expect(OUTLET_ID_PRESET).toBe('\\d{5,10}');
    expect(validateOutletIdFormat({ pattern: OUTLET_ID_PRESET, samples: ['12345', '1234567890'] })).toEqual([]);
  });
  it('requires at least one sample ID when a pattern is set', () => {
    expect(validateOutletIdFormat({ pattern: '\\d+' }).join(' ')).toMatch(/sample/i);
  });
  it('rejects a pattern that does not compile', () => {
    expect(validateOutletIdFormat({ pattern: '([a-z', samples: ['a'] }).join(' ')).toMatch(/not a valid pattern/i);
  });
  it('rejects a pattern over 100 characters', () => {
    expect(validateOutletIdFormat({ pattern: 'a'.repeat(101), samples: ['a'] }).join(' ')).toMatch(/100/);
  });
  it('rejects back-references (numbered and named)', () => {
    expect(validateOutletIdFormat({ pattern: '(a)\\1', samples: ['aa'] }).join(' ')).toMatch(/back-reference/i);
    expect(validateOutletIdFormat({ pattern: '(?<x>a)\\k<x>', samples: ['aa'] }).join(' ')).toMatch(/back-reference/i);
  });
  it('an escaped backslash followed by a digit is NOT a back-reference', () => {
    expect(validateOutletIdFormat({ pattern: '\\\\1', samples: ['\\1'] })).toEqual([]);
  });
  it('lists every sample that does not match (anchored — a partial match is not a match)', () => {
    const errs = validateOutletIdFormat({ pattern: '\\d{5}', samples: ['12345', 'AB123', '123456'] });
    expect(errs.join(' ')).toContain('AB123');
    expect(errs.join(' ')).toContain('123456');
    expect(errs.join(' ')).not.toContain('"12345"');
  });
  it('validates length bounds 1…40 and min ≤ max, and samples against them', () => {
    expect(validateOutletIdFormat({ minLen: 0 }).join(' ')).toMatch(/1 and 40/);
    expect(validateOutletIdFormat({ maxLen: 41 }).join(' ')).toMatch(/1 and 40/);
    expect(validateOutletIdFormat({ minLen: 5, maxLen: 4 }).join(' ')).toMatch(/minimum/i);
    expect(validateOutletIdFormat({ minLen: 3, maxLen: 4, samples: ['12', '123'] }).join(' ')).toContain('"12"');
  });
});

describe('checkOutletId — length bounds BEFORE the anchored pattern', () => {
  const fmt = { pattern: '\\d{5,10}', minLen: 5, maxLen: 10 };
  it('passes a matching ID', () => expect(checkOutletId('12345', fmt)).toBeNull());
  it('fails short / long / pattern with a human reason', () => {
    expect(checkOutletId('1234', fmt)).toMatch(/at least 5/);
    expect(checkOutletId('12345678901', fmt)).toMatch(/at most 10/);
    expect(checkOutletId('1234X', fmt)).toMatch(/format/);
  });
  it('anchors the stored pattern (no partial match)', () => {
    expect(checkOutletId('x12345', { pattern: '\\d{5}' })).toMatch(/format/);
  });
  it('an empty ID or one over 40 characters is always refused', () => {
    expect(checkOutletId('  ', {})).toMatch(/empty/i);
    expect(checkOutletId('A'.repeat(41), {})).toMatch(/40/);
  });
  it('no format ⇒ any 1–40 char ID passes', () => expect(checkOutletId('ANY-ID_1', {})).toBeNull());
});
