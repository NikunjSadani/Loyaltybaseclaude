import * as XLSX from 'xlsx';
import {
  batchProblems,
  buildCardsTemplate,
  CARD_ALPHABET,
  CARD_NUMBER_RE,
  CARDS_FILE_MAX_ROWS,
  cardsPreviewId,
  MAX_CARDS_PER_BATCH,
  MAX_DENOMINATION_RUPEES,
  MAX_LINES_PER_BATCH,
  countReason,
  denominationToPaise,
  formatRupees,
  generateCardNumber,
  generateCardNumbers,
  parseCardsFile,
} from './cards.rules';

const xlsx = (rows: unknown[][]): Buffer => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'S');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
};
const CLUBS = [
  { id: 'c1', name: 'Gold' },
  { id: 'c2', name: 'Silver Club' },
];

describe('owner-fixed limits (plan §2 "Card batches") — unchanged', () => {
  it('200 lines/batch, 1,000 Excel rows, 2,00,000 cards/batch, ₹1,00,000 per card', () => {
    expect(MAX_LINES_PER_BATCH).toBe(200);
    expect(CARDS_FILE_MAX_ROWS).toBe(1_000);
    expect(MAX_CARDS_PER_BATCH).toBe(200_000);
    expect(MAX_DENOMINATION_RUPEES).toBe(100_000);
  });
});

describe('card numbers (OQ-11)', () => {
  it('alphabet has 31 chars and no look-alikes', () => {
    expect(CARD_ALPHABET).toHaveLength(31);
    for (const bad of ['0', 'O', '1', 'I', 'L']) expect(CARD_ALPHABET).not.toContain(bad);
  });
  it('prefix + dash + 8 chars from the alphabet', () => {
    for (let i = 0; i < 200; i++) expect(generateCardNumber('PL')).toMatch(CARD_NUMBER_RE);
    expect(generateCardNumber('ABCD', () => 0)).toBe('ABCD-22222222');
  });
  it('generateCardNumbers returns n distinct numbers even when the source repeats', () => {
    let i = 0;
    const seq = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1];
    const out = generateCardNumbers('PL', 2, () => seq[i++ % seq.length]);
    expect(new Set(out).size).toBe(2);
  });
});

describe('denomination / count rules', () => {
  it('whole rupees only, > 0, ≤ limit', () => {
    expect(denominationToPaise(50)).toEqual({ paise: 5000n, reason: null });
    expect(denominationToPaise('₹1,000')).toEqual({ paise: 100000n, reason: null });
    expect(denominationToPaise('10.5').reason).toMatch(/whole number/);
    expect(denominationToPaise(0).reason).toMatch(/more than ₹0/);
    expect(denominationToPaise('').reason).toMatch(/blank/);
    expect(denominationToPaise('abc').reason).toMatch(/not a number/);
    expect(denominationToPaise(100001).reason).toMatch(/limit/);
  });
  it('count 1..50,000 whole', () => {
    expect(countReason('1,000')).toEqual({ count: 1000, reason: null });
    expect(countReason(0).reason).toMatch(/at least 1/);
    expect(countReason(-3).reason).toMatch(/at least 1/);
    expect(countReason(2.5).reason).toMatch(/whole/);
    expect(countReason(50_001).reason).toMatch(/50,000/);
  });
  it('batchProblems lists empty, duplicates and the batch cap', () => {
    expect(batchProblems([], () => 'x')).toEqual(['Add at least one line (club, denomination, number of cards).']);
    const p = batchProblems(
      [
        { clubId: 'c1', amountPaise: 5000n, count: 10 },
        { clubId: 'c1', amountPaise: 5000n, count: 5 },
      ],
      () => 'Gold',
    );
    expect(p.join(' ')).toMatch(/Gold ₹50 appears 2 times/);
    const big = Array.from({ length: 5 }, (_, i) => ({ clubId: 'c1', amountPaise: BigInt(i + 1) * 100n, count: 50_000 }));
    expect(batchProblems(big, () => 'Gold').join(' ')).toMatch(/at most 2,00,000 cards/);
  });
  it('formatRupees', () => {
    expect(formatRupees(123456700n)).toBe('₹12,34,567');
    expect(formatRupees(150n)).toBe('₹1.50');
  });
});

describe('parseCardsFile', () => {
  it('classifies every row with all its reasons; duplicates reject every copy', () => {
    const f = parseCardsFile(
      xlsx([
        ['Club', 'Denomination (₹)', 'Number of cards'],
        ['gold', 50, 1000],
        ['Silver  club', '20', '500'],
        ['', '', ''],
        ['Platinum', 10.5, 0],
        ['Gold', 100, 10],
        ['GOLD', 100, 20],
      ]),
      CLUBS,
    );
    expect(f.fileError).toBeNull();
    expect(f.rowsInFile).toBe(6);
    expect(f.blankRows).toBe(1);
    expect(f.rows).toEqual([
      { rowNumber: 2, clubId: 'c1', clubName: 'Gold', amountPaise: 5000n, count: 1000 },
      { rowNumber: 3, clubId: 'c2', clubName: 'Silver Club', amountPaise: 2000n, count: 500 },
    ]);
    expect(f.rejected.map((r) => r.rowNumber)).toEqual([5, 6, 7]);
    expect(f.rejected[0].reasons).toHaveLength(3);
    expect(f.rejected[1].reasons[0]).toMatch(/more than once in the file \(rows 6, 7\)/);
    expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it('whole-file errors: missing columns, no rows, unreadable', () => {
    expect(parseCardsFile(xlsx([['Club', 'Amount']]), CLUBS).fileError).toMatch(/"Number of cards"/);
    expect(parseCardsFile(xlsx([['Club', 'Denomination', 'Count']]), CLUBS).fileError).toMatch(/no data rows/);
    expect(parseCardsFile(Buffer.from('not a spreadsheet at all'), CLUBS).fileError).toBeTruthy();
  });
  it('zip-bomb guard: a huge sheet is read only up to limit + 1 data rows (sheetRows); the limit itself passes', () => {
    const big: unknown[][] = [['Club', 'Denomination', 'Count']];
    for (let i = 0; i < CARDS_FILE_MAX_ROWS + 5_000; i++) big.push(['Gold', 50, 1]);
    const f = parseCardsFile(xlsx(big), CLUBS);
    expect(f.fileError).toMatch(/more than 1000 rows — the limit is 1000/);
    expect(f.rowsInFile).toBe(CARDS_FILE_MAX_ROWS + 1);
    const ok: unknown[][] = [['Club', 'Denomination', 'Count']];
    for (let i = 0; i < CARDS_FILE_MAX_ROWS; i++) ok.push(['Gold', 50 + i, 1]);
    expect(parseCardsFile(xlsx(ok), CLUBS).fileError).toBeNull();
  });
  it('the template parses back (example row valid)', () => {
    const f = parseCardsFile(buildCardsTemplate(CLUBS, 'PL'), CLUBS);
    expect(f.fileError).toBeNull();
    expect(f.rows).toHaveLength(1);
  });
  it('template neutralises a formula-looking club name', () => {
    const buf = buildCardsTemplate([{ id: 'x', name: '=HYPERLINK("http://evil")' }], 'PL');
    const wb = XLSX.read(buf, { type: 'buffer' });
    const cell = wb.Sheets.Cards['A2'];
    expect(cell.f).toBeUndefined();
    expect(String(cell.v).startsWith('=')).toBe(false);
  });
});

describe('cardsPreviewId (stale-tab guard)', () => {
  const base = { campaignId: 'k', fileSha256: 'a'.repeat(64), cardPrefix: 'PL', clubs: CLUBS, batches: [{ id: 'b1', cancelledAt: null }] };
  it('stable for the same state, changes when anything changes', () => {
    expect(cardsPreviewId(base)).toBe(cardsPreviewId({ ...base, clubs: [...CLUBS].reverse() }));
    expect(cardsPreviewId(base)).not.toBe(cardsPreviewId({ ...base, batches: [...base.batches, { id: 'b2', cancelledAt: null }] }));
    expect(cardsPreviewId(base)).not.toBe(cardsPreviewId({ ...base, batches: [{ id: 'b1', cancelledAt: new Date(0) }] }));
    expect(cardsPreviewId(base)).not.toBe(cardsPreviewId({ ...base, clubs: [{ id: 'c1', name: 'Gold2' }, CLUBS[1]] }));
    expect(cardsPreviewId(base)).not.toBe(cardsPreviewId({ ...base, fileSha256: 'b'.repeat(64) }));
  });
});
