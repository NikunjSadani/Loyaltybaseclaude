import {
  checkOutletId,
  cleanOutletIdSamples,
  describeOutletIdFormat,
  OUTLET_ID_PRESET,
  outletIdSamplesOf,
  validateOutletIdFormat,
} from './outlet-id-format';

describe('describeOutletIdFormat — a human description, never the raw pattern (runtime walkthrough #2 F-c)', () => {
  it('describes the old-app preset as "5–10 digits"', () => {
    expect(describeOutletIdFormat({ pattern: '\\d{5,10}' })).toBe('5–10 digits');
    expect(describeOutletIdFormat({ pattern: '[0-9]{6}' })).toBe('6 digits');
    expect(describeOutletIdFormat({ pattern: '\\d+' })).toBe('one or more digits');
    expect(describeOutletIdFormat({ pattern: '\\d{4,}' })).toBe('at least 4 digits');
  });
  it('folds the length bounds into the description', () => {
    expect(describeOutletIdFormat({ pattern: '\\d{5,10}', minLen: 6, maxLen: 8 })).toBe('6–8 digits');
    expect(describeOutletIdFormat({ pattern: '\\d+', maxLen: 12 })).toBe('1–12 digits');
  });
  it('describes letter / mixed classes and a fixed prefix', () => {
    expect(describeOutletIdFormat({ pattern: '[A-Z0-9]{8}' })).toBe('8 capital letters or digits');
    expect(describeOutletIdFormat({ pattern: '[A-Za-z]{3,5}' })).toBe('3–5 letters');
    expect(describeOutletIdFormat({ pattern: 'OUT\\d{5}' })).toBe('"OUT" followed by 5 digits');
    expect(describeOutletIdFormat({ pattern: 'OUT\\d{3,6}', maxLen: 8 })).toBe('"OUT" followed by 3–5 digits');
  });
  it('a pattern it cannot describe shows the campaign sample IDs, never the regex', () => {
    const t = describeOutletIdFormat({ pattern: '(AB|CD)\\d{4}', samples: ['AB1234', 'CD9876'] });
    expect(t).toBe('e.g. AB1234, CD9876');
    expect(t).not.toContain('\\');
    expect(describeOutletIdFormat({ pattern: '(AB|CD)\\d{4}', minLen: 6, maxLen: 6, samples: ['AB1234'] })).toBe('6 characters, e.g. AB1234');
  });
  it('no samples on file (older campaign) → an honest generic text, still no regex', () => {
    const t = describeOutletIdFormat({ pattern: '(AB|CD)\\d{4}' });
    expect(t).toBe("the campaign's own outlet-ID format");
    expect(describeOutletIdFormat({ pattern: '(AB|CD)\\d{4}', minLen: 6, maxLen: 6 })).toBe("6 characters, in the campaign's own outlet-ID format");
  });
  it('impossible bounds for a simple pattern fall back instead of describing nonsense', () => {
    expect(describeOutletIdFormat({ pattern: '\\d{5}', minLen: 7, samples: [] })).toBe("at least 7 characters, in the campaign's own outlet-ID format");
  });
  it('no pattern → the length bounds alone (or the any-ID default)', () => {
    expect(describeOutletIdFormat({})).toBe('any outlet ID up to 40 characters');
    expect(describeOutletIdFormat({ minLen: 6, maxLen: 8 })).toBe('6–8 characters');
    expect(describeOutletIdFormat({ minLen: 6, maxLen: 6 })).toBe('6 characters');
    expect(describeOutletIdFormat({ maxLen: 9 })).toBe('at most 9 characters');
  });
});

describe('outlet-ID sample storage helpers', () => {
  it('cleanOutletIdSamples trims, drops blanks + duplicates, caps at 5', () => {
    expect(cleanOutletIdSamples([' 12345 ', '', '12345', 'a', 'b', 'c', 'd', 'e'])).toEqual(['12345', 'a', 'b', 'c', 'd']);
    expect(cleanOutletIdSamples(undefined)).toEqual([]);
  });
  it('outletIdSamplesOf reads settings.outletIdSamples defensively', () => {
    expect(outletIdSamplesOf({ outletIdSamples: ['1', 2, '3'] })).toEqual(['1', '3']);
    expect(outletIdSamplesOf(null)).toEqual([]);
    expect(outletIdSamplesOf({ outletIdSamples: 'x' })).toEqual([]);
  });
});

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
