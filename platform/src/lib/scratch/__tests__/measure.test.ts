/// <reference types="vitest/globals" />
/**
 * Scratch measure helper (owner 2026-12-17, Pladis): CASES vs VALUE_INR words, formats and typed-value clean-up.
 * Run: npx vitest run src/lib/scratch/__tests__/measure.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  formatMeasure,
  measureAmount,
  measureColumn,
  measureFieldLabel,
  measureMinLabel,
  measureNoun,
  measureOf,
  measureProblem,
  measureInputCents,
  normaliseMeasureInput,
  parseRupees,
  rupeeInputText,
  rupeeThresholdProblem,
  VALUE_FORMAT_MESSAGE,
  VALUE_TOO_LARGE_MESSAGE,
  VALUE_ZERO_MESSAGE,
} from '../measure';
import { casesProblem } from '../redeem';

describe('measureOf', () => {
  it('missing / unknown / null → CASES; VALUE_INR only when said', () => {
    expect(measureOf(undefined)).toBe('CASES');
    expect(measureOf(null)).toBe('CASES');
    expect(measureOf({})).toBe('CASES');
    expect(measureOf({ measure: null })).toBe('CASES');
    expect(measureOf({ measure: 'WEIGHT' })).toBe('CASES');
    expect(measureOf('CASES')).toBe('CASES');
    expect(measureOf({ measure: 'VALUE_INR' })).toBe('VALUE_INR');
    expect(measureOf('VALUE_INR')).toBe('VALUE_INR');
  });
});

describe('labels', () => {
  it('CASES vs VALUE_INR words', () => {
    expect(measureFieldLabel('CASES')).toBe('Cumulative cases');
    expect(measureFieldLabel('VALUE_INR')).toBe('Total purchase value so far (₹)');
    expect(measureNoun('CASES')).toBe('cases');
    expect(measureNoun('VALUE_INR')).toBe('purchase value');
    expect(measureColumn('CASES')).toBe('Cases');
    expect(measureColumn('VALUE_INR')).toBe('Purchase value (₹)');
    expect(measureMinLabel('CASES')).toBe('Minimum cases');
    expect(measureMinLabel('VALUE_INR')).toBe('Minimum purchase value (₹)');
  });
});

describe('formatMeasure', () => {
  it('CASES: the value exactly as the server sent it', () => {
    expect(formatMeasure('14.9', 'CASES')).toBe('14.9');
    expect(formatMeasure('100000', 'CASES')).toBe('100000');
    expect(formatMeasure('0', 'CASES')).toBe('0');
  });
  it('VALUE_INR: ₹ + en-IN grouping, paise only when there are paise', () => {
    expect(formatMeasure('100000', 'VALUE_INR')).toBe('₹1,00,000');
    expect(formatMeasure('100000.00', 'VALUE_INR')).toBe('₹1,00,000');
    expect(formatMeasure('100000.5', 'VALUE_INR')).toBe('₹1,00,000.50');
    expect(formatMeasure('12345678.25', 'VALUE_INR')).toBe('₹1,23,45,678.25');
    expect(formatMeasure(30000, 'VALUE_INR')).toBe('₹30,000');
    expect(formatMeasure('0', 'VALUE_INR')).toBe('₹0');
    expect(formatMeasure('-1500', 'VALUE_INR')).toBe('-₹1,500');
  });
  it('VALUE_INR: empty → —, non-numeric → the raw text (never a made-up 0)', () => {
    expect(formatMeasure('', 'VALUE_INR')).toBe('—');
    expect(formatMeasure(null, 'VALUE_INR')).toBe('—');
    expect(formatMeasure('n/a', 'VALUE_INR')).toBe('n/a');
  });
  it('measureAmount: "14.5 cases" · "₹15,000"', () => {
    expect(measureAmount('14.5', 'CASES')).toBe('14.5 cases');
    expect(measureAmount('15000', 'VALUE_INR')).toBe('₹15,000');
  });
});

describe('normaliseMeasureInput', () => {
  it('CASES: only trimmed (unchanged behaviour)', () => {
    expect(normaliseMeasureInput(' 14.5 ', 'CASES')).toBe('14.5');
    expect(normaliseMeasureInput('1,000', 'CASES')).toBe('1,000');
  });
  it('VALUE_INR: only the outer whitespace goes — the server parses the rep\'s own text (inner commas / spaces kept)', () => {
    expect(normaliseMeasureInput(' 1,00,000 ', 'VALUE_INR')).toBe('1,00,000');
    expect(normaliseMeasureInput('₹ 1,00,000.50', 'VALUE_INR')).toBe('₹ 1,00,000.50');
    expect(normaliseMeasureInput('1500,50', 'VALUE_INR')).toBe('1500,50');
    expect(normaliseMeasureInput('150 00', 'VALUE_INR')).toBe('150 00');
  });
});

describe('measureProblem', () => {
  it('CASES: the same words as casesProblem (unchanged)', () => {
    for (const v of ['', '0', '14.5', 'abc', '1.234', '1,000']) expect(measureProblem(v, 'CASES')).toBe(casesProblem(v));
    expect(measureProblem('', 'CASES')).toBe('Enter the cumulative cases sold so far.');
  });
  it('VALUE_INR: mirrors the server — plain / Indian / western grouping + ₹ / Rs prefix pass', () => {
    for (const v of ['15000', '1,00,000', '100,000', '₹ 1,00,000.50', 'Rs. 15000', 'Rs 15000', 'INR 15,000', '12,34,567', '1,234,567', '99999999.99'])
      expect(measureProblem(v, 'VALUE_INR')).toBeNull();
  });
  it('VALUE_INR: badly grouped / spaced / junk values get the server\'s own words', () => {
    for (const v of ['1500,50', '1,0000', '150 00', '15000.123', 'fifteen', '₹', 'Rs.', ',000', '1,00,00'])
      expect(measureProblem(v, 'VALUE_INR')).toBe(VALUE_FORMAT_MESSAGE);
    expect(measureProblem('', 'VALUE_INR')).toMatch(/total purchase value/);
    expect(measureProblem('0', 'VALUE_INR')).toBe(VALUE_ZERO_MESSAGE);
    expect(measureProblem('100000000', 'VALUE_INR')).toBe(VALUE_TOO_LARGE_MESSAGE); // 9 integer digits
  });
});

describe('parseRupees / measureInputCents / thresholds', () => {
  it('parses to paise exactly like the server', () => {
    expect(parseRupees('1,00,000')).toEqual({ cents: 10000000 });
    expect(parseRupees('100,000')).toEqual({ cents: 10000000 });
    expect(parseRupees('₹ 1,00,000.5')).toEqual({ cents: 10000050 });
    expect(parseRupees('0', { allowZero: true })).toEqual({ cents: 0 });
    expect(parseRupees('1500,50')).toEqual({ error: VALUE_FORMAT_MESSAGE });
  });
  it('compares by paise: "15,000" and "15000" are the same value; CASES by the number', () => {
    expect(measureInputCents('15,000', 'VALUE_INR')).toBe(measureInputCents('15000', 'VALUE_INR'));
    expect(measureInputCents('1500,50', 'VALUE_INR')).toBeNull();
    expect(measureInputCents(' 14.5 ', 'CASES')).toBe(1450);
  });
  it('threshold: empty refused (never sent as 0), ₹0 allowed, bad grouping refused', () => {
    expect(rupeeThresholdProblem('')).toMatch(/Enter the minimum purchase value/);
    expect(rupeeThresholdProblem('  ')).toMatch(/Enter the minimum purchase value/);
    expect(rupeeThresholdProblem('0')).toBeNull();
    expect(rupeeThresholdProblem('₹ 1,00,000')).toBeNull();
    expect(rupeeThresholdProblem('1500,50')).toBe(VALUE_FORMAT_MESSAGE);
    expect(rupeeThresholdProblem('₹')).toBe(VALUE_FORMAT_MESSAGE);
  });
  it('prefill: en-IN grouped, no ₹, no ".00"', () => {
    expect(rupeeInputText('100000')).toBe('1,00,000');
    expect(rupeeInputText('100000.00')).toBe('1,00,000');
    expect(rupeeInputText('250000.5')).toBe('2,50,000.50');
    expect(rupeeInputText('0')).toBe('0');
  });
});

describe('transactions Excel follows the measure', () => {
  it('VALUE_INR names the two columns in ₹; CASES (default) keeps "Cases before / after" in the same place', async () => {
    const { exportSheetRows } = await import('../reports');
    const txRow = () =>
      ({
        id: 'r1', ref: 'SC-PL25-000001', createdAt: '2026-12-01T05:00:00.000Z', outletCode: 'A1', outletName: 'Ravi', inList: true,
        outletMobile: '9876543210', club: { id: 'g', name: 'Gold' }, cardCount: 1, casesBefore: '30000', casesAfter: '145000.5',
        outletProgress: 'LINK_SENT', firstOpenedAt: null, upiCaptured: false, scratchCompletedAt: null, linkIssuedAt: '2026-12-01T05:00:00.000Z',
        linkSendCount: 1, zoneKey: 'UNZONED', redeemedBy: { id: 's1', name: 'Asha', employeeCode: 'E1', levelCode: null, removed: false },
        cards: [{ id: 'k1', cardNumber: 'PL-AAAAAAAA', amountPaise: null, approvalStatus: null, payoutStatus: null }],
        totalAmountPaise: null, revealedAmountPaise: '0', delivery: null, deliveryProblem: null, canResend: false,
        resendBlockedReason: null, canRotateLink: false, flags: null,
      }) as unknown as import('../reports').ScratchTxRow;
    const cases = exportSheetRows([txRow()])[0];
    const value = exportSheetRows([txRow()], false, 'VALUE_INR')[0];
    expect(cases).toHaveProperty('Cases before');
    expect(cases).not.toHaveProperty('Purchase value before (₹)');
    // CASES cells exactly as the server sent them; ₹ cells are real numbers (sortable / summable in Excel).
    expect(cases['Cases before']).toBe('30000');
    expect(cases['Cases after']).toBe('145000.5');
    expect(value).toHaveProperty('Purchase value before (₹)', 30000);
    expect(value).toHaveProperty('Purchase value after (₹)', 145000.5);
    expect(value).not.toHaveProperty('Cases before');
    // Same column position as the CASES file.
    expect(Object.keys(value).indexOf('Purchase value before (₹)')).toBe(Object.keys(cases).indexOf('Cases before'));
  });
});
