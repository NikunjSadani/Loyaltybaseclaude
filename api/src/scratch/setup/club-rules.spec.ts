import { casesToHundredths, unreachableBandWarnings, validateBands, validateClubLadder, validateCases } from './club-rules';

describe('casesToHundredths / validateCases — Decimal(10,2), no float drift', () => {
  it('converts numbers, strings and Decimal-likes exactly', () => {
    expect(casesToHundredths(14.9)).toBe(1490);
    expect(casesToHundredths('15')).toBe(1500);
    expect(casesToHundredths({ toString: () => '0.10' })).toBe(10);
  });
  it('validateCases refuses negatives, > 2 decimals, too large, non-numbers', () => {
    expect(validateCases(0, 'x')).toBeNull();
    expect(validateCases(-1, 'x')).toMatch(/0 or more/);
    expect(validateCases(1.234, 'x')).toMatch(/2 decimal/);
    expect(validateCases(1e9, 'x')).toMatch(/too large/);
    expect(validateCases(Number.NaN, 'x')).toMatch(/number/);
  });
});

describe('validateBands (§2.3 ScratchBand)', () => {
  const club = { minCases: 10, capPerOutlet: 3 };
  it('accepts a valid ladder', () => {
    expect(validateBands(club, [{ minCases: 10, cards: 1 }, { minCases: 20, cards: 2 }, { minCases: 30, cards: 3 }])).toEqual([]);
  });
  it('needs at least one band', () => {
    expect(validateBands(club, []).join(' ')).toMatch(/at least one band/i);
  });
  it('first band must start at the club minimum', () => {
    expect(validateBands(club, [{ minCases: 12, cards: 1 }]).join(' ')).toMatch(/first band/i);
  });
  it('bands strictly ascending (duplicates refused)', () => {
    expect(validateBands(club, [{ minCases: 10, cards: 1 }, { minCases: 10, cards: 2 }]).join(' ')).toMatch(/ascending/i);
  });
  it('cards non-decreasing', () => {
    expect(validateBands(club, [{ minCases: 10, cards: 2 }, { minCases: 20, cards: 1 }]).join(' ')).toMatch(/fewer cards/i);
  });
  it('1 ≤ cards ≤ capPerOutlet', () => {
    expect(validateBands(club, [{ minCases: 10, cards: 0 }]).join(' ')).toMatch(/between 1 and 3/);
    expect(validateBands(club, [{ minCases: 10, cards: 4 }]).join(' ')).toMatch(/between 1 and 3/);
  });
  it('unsorted input is judged after sorting by cases (order of entry does not matter)', () => {
    expect(validateBands(club, [{ minCases: 20, cards: 2 }, { minCases: 10, cards: 1 }])).toEqual([]);
  });
});

describe('validateClubLadder — sortOrder follows ascending cases, no duplicate thresholds or names', () => {
  it('accepts an ascending ladder', () => {
    expect(validateClubLadder([
      { name: 'Silver', sortOrder: 1, minCases: 10 },
      { name: 'Gold', sortOrder: 2, minCases: 25 },
    ])).toEqual([]);
  });
  it('refuses a sort order that disagrees with the case thresholds', () => {
    expect(validateClubLadder([
      { name: 'Silver', sortOrder: 2, minCases: 10 },
      { name: 'Gold', sortOrder: 1, minCases: 25 },
    ]).join(' ')).toMatch(/order/i);
  });
  it('refuses two clubs with the same minimum cases / sort order / name (case-insensitive name)', () => {
    const errs = validateClubLadder([
      { name: 'Gold', sortOrder: 1, minCases: 10 },
      { name: 'gold', sortOrder: 1, minCases: 10 },
    ]).join(' ');
    expect(errs).toMatch(/minimum cases/i);
    expect(errs).toMatch(/sort order/i);
    expect(errs).toMatch(/name/i);
  });
  it('validates cap 1…6 (D16)', () => {
    expect(validateClubLadder([{ name: 'A', sortOrder: 1, minCases: 1, capPerOutlet: 7 }]).join(' ')).toMatch(/1 and 6/);
    expect(validateClubLadder([{ name: 'A', sortOrder: 1, minCases: 1, capPerOutlet: 0 }]).join(' ')).toMatch(/1 and 6/);
  });
  it('refuses a blank name', () => {
    expect(validateClubLadder([{ name: '  ', sortOrder: 1, minCases: 1 }]).join(' ')).toMatch(/name/i);
  });
});

describe('unreachableBandWarnings', () => {
  it('flags a band at or above the next club threshold (an outlet there falls into the next club)', () => {
    const w = unreachableBandWarnings([
      { name: 'Silver', minCases: 10, bands: [{ minCases: 10, cards: 1 }, { minCases: 30, cards: 2 }] },
      { name: 'Gold', minCases: 25, bands: [{ minCases: 25, cards: 3 }] },
    ]);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/Silver/);
    expect(w[0]).toMatch(/Gold/);
  });
  it('no warning when every band is inside its club range', () => {
    expect(unreachableBandWarnings([{ name: 'A', minCases: 1, bands: [{ minCases: 1, cards: 1 }] }])).toEqual([]);
  });
});
