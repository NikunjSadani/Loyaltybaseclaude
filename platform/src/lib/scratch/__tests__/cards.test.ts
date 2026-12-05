// @vitest-environment node
/// <reference types="vitest/globals" />
/** lib/scratch/cards — money formatting (exact), form checks (every problem), URLs/bodies, formula-safe rejected-rows workbook. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as XLSX from 'xlsx';
import { buildRejectedCardsWorkbook, createOutcomeUncertain, formatPaise, formLineProblems, scratchCardsApi, toCreateBody } from '../cards';

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
const reply = (data: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data }) });
const names: Record<string, string> = { k1: 'Gold', k2: 'Silver' };
const clubName = (id: string) => names[id];

describe('formatPaise', () => {
  it('Indian grouping, exact BigInt, paise shown only when present', () => {
    expect(formatPaise('12345678900')).toBe('₹12,34,56,789');
    expect(formatPaise(5000)).toBe('₹50');
    expect(formatPaise('150')).toBe('₹1.50');
    expect(formatPaise('900719925474099312')).toBe('₹9,00,71,99,25,47,40,993.12');
    expect(formatPaise('x')).toBe('—');
  });
});

describe('formLineProblems', () => {
  it('lists every problem per line, ignores blank rows, flags duplicates and the batch cap', () => {
    const p = formLineProblems(
      [
        { clubId: '', amountRupees: '10.5', count: '0' },
        { clubId: '', amountRupees: '', count: '' },
        { clubId: 'k1', amountRupees: '50', count: '100' },
        { clubId: 'k1', amountRupees: '₹50', count: '1,000' },
        { clubId: 'k2', amountRupees: '200000', count: '60000' },
      ],
      clubName,
    );
    expect(p[0]).toBe('Line 1: choose a club; denomination must be whole rupees; number of cards must be a whole number, at least 1.');
    expect(p[1]).toMatch(/^Line 5: denomination can be at most ₹1,00,000; number of cards can be at most 50,000 per line\.$/);
    expect(p[2]).toMatch(/Lines 3, 4: Gold ₹50 appears more than once/);
    expect(formLineProblems([{ clubId: '', amountRupees: '', count: '' }], clubName)).toEqual(['Add at least one line (club, denomination, number of cards).']);
    const big = Array.from({ length: 5 }, (_, i) => ({ clubId: 'k1', amountRupees: String(i + 1), count: '50000' }));
    expect(formLineProblems(big, clubName).join(' ')).toMatch(/at most 2,00,000 cards/);
    expect(formLineProblems([{ clubId: 'k1', amountRupees: '50', count: '10' }], clubName)).toEqual([]);
  });
  it('toCreateBody drops blank rows, parses numbers, trims note', () => {
    expect(
      toCreateBody(
        [
          { clubId: 'k1', amountRupees: '₹1,000', count: '2,000' },
          { clubId: '', amountRupees: '', count: '' },
        ],
        '  first  ',
      ),
    ).toEqual({ lines: [{ clubId: 'k1', amountRupees: 1000, count: 2000 }], note: 'first' });
    expect(toCreateBody([{ clubId: 'k1', amountRupees: '5', count: '1' }], ' ')).toEqual({ lines: [{ clubId: 'k1', amountRupees: 5, count: 1 }] });
  });
});

describe('scratchCardsApi', () => {
  it('summary / create / cancel URLs and bodies', async () => {
    fetchMock.mockReturnValue(reply({}));
    await scratchCardsApi.summary('c 1');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/setup/campaigns/c%201/cards');
    await scratchCardsApi.create('c1', [{ clubId: 'k1', amountRupees: '50', count: '10' }], '');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/scratch/setup/campaigns/c1/cards');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ lines: [{ clubId: 'k1', amountRupees: 50, count: 10 }] });
    await scratchCardsApi.cancel('c1', 'b/1', '  typo  ');
    expect(fetchMock.mock.calls[2][0]).toBe('/api/scratch/setup/campaigns/c1/cards/batches/b%2F1/cancel');
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({ reason: 'typo' });
    expect(scratchCardsApi.templateUrl('c1')).toBe('/api/scratch/setup/campaigns/c1/cards/template');
  });
  it('confirm posts the same file to upload/:previewId/confirm', async () => {
    fetchMock.mockReturnValue(reply({}));
    await scratchCardsApi.confirm('c1', 'cp9', new File(['x'], 'c.xlsx'));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/setup/campaigns/c1/cards/upload/cp9/confirm');
    expect((fetchMock.mock.calls[0][1].body as FormData).get('file')).toBeInstanceOf(File);
  });
});

describe('buildRejectedCardsWorkbook', () => {
  it('neutralises formula-looking cells', () => {
    const buf = buildRejectedCardsWorkbook([{ rowNumber: 3, club: '=HYPERLINK("http://x")', denomination: '5', count: '1', reasons: ['Club unknown'] }]);
    const wb = XLSX.read(buf, { type: 'array' });
    const c = wb.Sheets['Rejected rows']['B2'];
    expect(c.f).toBeUndefined();
    expect(String(c.v).startsWith('=')).toBe(false);
  });
});

describe('createOutcomeUncertain (audit 2026-12-04)', () => {
  it('unknown only for no reply / 5xx / timeouts / an empty 2xx — an explicit refusal is definite', () => {
    expect(createOutcomeUncertain({ ok: false, message: "Couldn't reach the server." })).toBe(true);
    expect(createOutcomeUncertain({ ok: false, status: 502, message: 'Bad gateway' })).toBe(true);
    expect(createOutcomeUncertain({ ok: false, status: 408, message: 'Timeout' })).toBe(true);
    expect(createOutcomeUncertain({ ok: false, status: 200, message: 'The server reply was empty. Please refresh the page.' })).toBe(true);
    expect(createOutcomeUncertain({ ok: false, status: 200, message: 'Club X is locked.' })).toBe(false);
    expect(createOutcomeUncertain({ ok: false, status: 409, message: 'The batch this request created was cancelled' })).toBe(false);
    expect(createOutcomeUncertain({ ok: true, data: {} })).toBe(false);
  });
});
