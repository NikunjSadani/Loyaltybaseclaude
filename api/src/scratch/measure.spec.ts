import {
  CASES_FORMAT_MESSAGE,
  CASES_ZERO_MESSAGE,
  formatInr,
  formatMeasure,
  measureAmountText,
  measureBeforeAfterHeaders,
  measureHeader,
  measureNoun,
  measureOf,
  parseMeasure,
  parseRupees,
  VALUE_FORMAT_MESSAGE,
  VALUE_TOO_LARGE_MESSAGE,
  VALUE_ZERO_MESSAGE,
} from './measure';
import { computeEntitlement, parseCases, type ClubRule } from './redeem/redeem.rules';
import { refusalFor } from './tier-visibility';

describe('measureOf — absent / unknown ⇒ CASES (every older campaign unchanged)', () => {
  it.each([
    [undefined, 'CASES'],
    [null, 'CASES'],
    [{}, 'CASES'],
    [[], 'CASES'],
    ['VALUE_INR', 'CASES'],
    [{ measure: 'cases' }, 'CASES'],
    [{ measure: 'value_inr' }, 'CASES'],
    [{ measure: 'CASES' }, 'CASES'],
    [{ measure: 'VALUE_INR' }, 'VALUE_INR'],
  ])('%j ⇒ %s', (settings, want) => {
    expect(measureOf(settings)).toBe(want);
  });
});

describe('formatting', () => {
  it('formatInr: en-IN grouping, paise only when present', () => {
    expect(formatInr(0)).toBe('₹0');
    expect(formatInr(99_900)).toBe('₹999');
    expect(formatInr(100_000)).toBe('₹1,000');
    expect(formatInr(10_000_000)).toBe('₹1,00,000');
    expect(formatInr(10_000_050)).toBe('₹1,00,000.50');
    expect(formatInr(10_000_005)).toBe('₹1,00,000.05');
    expect(formatInr(1_234_567_800)).toBe('₹1,23,45,678');
    expect(formatInr(9_999_999_999)).toBe('₹9,99,99,999.99');
  });
  it('formatMeasure / measureAmountText per measure', () => {
    expect(formatMeasure(1450, 'CASES')).toBe('14.5');
    expect(formatMeasure(1500, 'CASES')).toBe('15');
    expect(formatMeasure(1405, 'CASES')).toBe('14.05');
    expect(formatMeasure(10_000_000, 'VALUE_INR')).toBe('₹1,00,000');
    expect(measureAmountText(1450, 'CASES')).toBe('14.5 cases');
    expect(measureAmountText(1_500_000, 'VALUE_INR')).toBe('₹15,000');
  });
  it('nouns and headers', () => {
    expect(measureNoun('CASES')).toBe('cumulative cases');
    expect(measureNoun('VALUE_INR')).toBe('total purchase value');
    expect(measureHeader('CASES')).toBe('Cumulative cases');
    expect(measureHeader('VALUE_INR')).toBe('Purchase value (₹)');
    expect(measureBeforeAfterHeaders('CASES')).toEqual(['Cases before', 'Cases after']);
    expect(measureBeforeAfterHeaders('VALUE_INR')).toEqual(['Purchase value before (₹)', 'Purchase value after (₹)']);
  });
});

describe('parseMeasure — CASES is EXACTLY the historical rule', () => {
  it.each([
    ['14.5', 1450],
    ['15', 1500],
    [' 15 ', 1500],
    ['0.01', 1],
    ['99999999.99', 9_999_999_999],
    [14.5, 1450],
  ])('%j ⇒ %d', (raw, cents) => {
    expect(parseMeasure(raw, 'CASES')).toEqual({ cents });
    expect(parseCases(raw)).toEqual({ cents });
  });
  it.each(['1,000', '₹15', 'Rs 15', '14.555', 'abc', '', '123456789', '-1', '1e3'])('%j ⇒ the old format refusal', (raw) => {
    expect(parseMeasure(raw, 'CASES')).toEqual({ error: CASES_FORMAT_MESSAGE });
    expect(parseCases(raw)).toEqual({ error: CASES_FORMAT_MESSAGE });
  });
  it('0 ⇒ the old "more than 0" refusal (byte-identical wording)', () => {
    expect(parseMeasure('0', 'CASES')).toEqual({ error: CASES_ZERO_MESSAGE });
    expect(CASES_FORMAT_MESSAGE).toBe('Enter the cumulative cases as a number (up to 2 decimals), e.g. 14.5.');
    expect(CASES_ZERO_MESSAGE).toBe('Cumulative cases must be more than 0.');
  });
});

describe('parseMeasure — VALUE_INR takes separators and a rupee prefix', () => {
  it.each([
    ['100000', 10_000_000],
    ['1,00,000', 10_000_000],
    ['100,000', 10_000_000],
    ['₹1,00,000', 10_000_000],
    ['₹ 1,00,000.50', 10_000_050],
    ['Rs 15,000', 1_500_000],
    ['Rs. 15000', 1_500_000],
    ['rs.15000', 1_500_000],
    ['INR 2,500.5', 250_050],
    ['12,34,567', 123_456_700],
    ['1,234,567', 123_456_700],
    ['  15000  ', 1_500_000],
    ['99,999,999.99', 9_999_999_999],
    [15000, 1_500_000],
  ])('%j ⇒ %d', (raw, cents) => {
    expect(parseMeasure(raw, 'VALUE_INR')).toEqual({ cents });
  });
  it.each(['abc', '', '1,0000', '1,00,0000', ',100', '100,', '15000.555', '₹', '-500', '1e5', '15 000', '$500'])('%j ⇒ the rupee format refusal', (raw) => {
    expect(parseMeasure(raw, 'VALUE_INR')).toEqual({ error: VALUE_FORMAT_MESSAGE });
  });
  it('0 / ₹0.00 ⇒ "more than ₹0"', () => {
    expect(parseMeasure('0', 'VALUE_INR')).toEqual({ error: VALUE_ZERO_MESSAGE });
    expect(parseMeasure('₹0.00', 'VALUE_INR')).toEqual({ error: VALUE_ZERO_MESSAGE });
    expect(VALUE_ZERO_MESSAGE).toBe('Total purchase value must be more than ₹0.');
  });
  it('9+ integer digits ⇒ too large (the same 8-digit limit as cases)', () => {
    expect(parseMeasure('100000000', 'VALUE_INR')).toEqual({ error: VALUE_TOO_LARGE_MESSAGE });
    expect(parseMeasure('10,00,00,000', 'VALUE_INR')).toEqual({ error: VALUE_TOO_LARGE_MESSAGE });
  });
  it('parseRupees allowZero (setup thresholds)', () => {
    expect(parseRupees('0', { allowZero: true })).toEqual({ cents: 0 });
    expect(parseRupees('0')).toEqual({ error: VALUE_ZERO_MESSAGE });
  });
  it('format refusal wording', () => {
    expect(VALUE_FORMAT_MESSAGE).toBe('Enter the total purchase value in rupees (up to 2 decimals), e.g. 15,000.');
  });
});

describe('computeEntitlement wording follows the measure', () => {
  const clubs: ClubRule[] = [
    { id: 'silver', name: 'Silver', sortOrder: 1, minCasesCents: 1_000_000, capPerOutlet: 3, bands: [{ minCasesCents: 1_000_000, cards: 1 }, { minCasesCents: 2_500_000, cards: 2 }] },
    { id: 'gold', name: 'Gold', sortOrder: 2, minCasesCents: 10_000_000, capPerOutlet: 6, bands: [{ minCasesCents: 10_000_000, cards: 3 }] },
  ];
  const base = { clubs, mobileIssuedByClub: new Map<string, number>() };

  it('VALUE_INR: cases-down / below-lowest / other-club / nothing-new say ₹, never "cases"', () => {
    const down = computeEntitlement({ ...base, measure: 'VALUE_INR', outlet: { clubId: 'silver', casesCents: 1_500_000, cardsIssued: 1 }, casesCents: 1_200_000 });
    expect(down).toMatchObject({
      ok: false,
      code: 'CASES_DOWN',
      message: "Total purchase value can't go down — this outlet is already at ₹15,000. Enter the total purchased so far (₹15,000 or more).",
    });
    const low = computeEntitlement({ ...base, measure: 'VALUE_INR', outlet: null, casesCents: 500_050 });
    expect(low).toMatchObject({ ok: false, code: 'BELOW_LOWEST_CLUB', message: '₹5,000.50 is below the lowest club (Silver starts at ₹10,000).' });
    const other = computeEntitlement({ ...base, measure: 'VALUE_INR', outlet: { clubId: 'silver', casesCents: 1_000_000, cardsIssued: 1 }, casesCents: 12_000_000 });
    expect(other).toMatchObject({
      ok: false,
      code: 'OTHER_CLUB',
      message: 'This outlet is already in Silver for this campaign (one club per outlet). ₹1,20,000 falls in Gold.',
    });
    const none = computeEntitlement({ ...base, measure: 'VALUE_INR', outlet: { clubId: 'silver', casesCents: 1_000_000, cardsIssued: 1 }, casesCents: 1_500_000 });
    expect(none).toMatchObject({
      ok: false,
      code: 'NOTHING_NEW',
      message: '₹15,000 earns 1 card(s) in Silver and this outlet already has 1. No new cards until it reaches the next band.',
    });
    for (const r of [down, low, other, none]) expect(r.ok === false && r.message).not.toMatch(/cases/i);
  });

  it('CASES (and no measure given): the historical wording, byte for byte', () => {
    const casesClubs: ClubRule[] = [{ id: 'silver', name: 'Silver', sortOrder: 1, minCasesCents: 1000, capPerOutlet: 3, bands: [{ minCasesCents: 1000, cards: 1 }] }];
    for (const measure of ['CASES', undefined] as const) {
      const low = computeEntitlement({ clubs: casesClubs, mobileIssuedByClub: new Map(), outlet: null, casesCents: 450, ...(measure ? { measure } : {}) });
      expect(low).toMatchObject({ message: '4.5 cases is below the lowest club (Silver starts at 10 cases).' });
      const down = computeEntitlement({ clubs: casesClubs, mobileIssuedByClub: new Map(), outlet: { clubId: 'silver', casesCents: 1450, cardsIssued: 1 }, casesCents: 1200, ...(measure ? { measure } : {}) });
      expect(down).toMatchObject({ message: "Cumulative cases can't go down — this outlet is already at 14.5 cases. Enter the total sold so far (14.5 or more)." });
    }
  });

  it('tier-hidden refusals: VALUE_INR never says "cases"; CASES unchanged', () => {
    expect(refusalFor('BELOW_LOWEST_CLUB', 'x', true, 'VALUE_INR')).toBe('This purchase value is too low for any cards in this campaign.');
    expect(refusalFor('CASES_DOWN', 'x', true, 'VALUE_INR')).not.toMatch(/cases/i);
    expect(refusalFor('NOT_ENOUGH_CARDS', '', true, 'VALUE_INR')).not.toMatch(/cases/i);
    expect(refusalFor('OUTLET_CAP_REACHED', 'x', true, 'VALUE_INR')).toBe('This outlet already has the most cards allowed.');
    expect(refusalFor('BELOW_LOWEST_CLUB', 'x', true)).toBe('These cases are too few for any cards in this campaign.');
    expect(refusalFor('BELOW_LOWEST_CLUB', 'own words', false, 'VALUE_INR')).toBe('own words');
  });
});
