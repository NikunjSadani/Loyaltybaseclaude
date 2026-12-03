/**
 * WP-B2 pure rules: export codes, the result-file parser and the §5.2a classifier (every allowed transition and every
 * refused case incl. the two-unreconciled-exports wording), plus the CREDITED trigger (M9 / OQ-17).
 */
import * as XLSX from 'xlsx';
import { SPREADSHEET_UPLOAD_MAX_BYTES } from '../../common/upload-limits';
import {
  PAYOUT_IMPORT_MAX_ROWS,
  buildPayoutExportRows,
  classifyPayoutRows,
  creditedMessageDue,
  exportCodeOf,
  parseExportCode,
  parsePayoutSheet,
  parsePayoutStatus,
  payoutDatesSummary,
  twoExportsReason,
  utrFormatError,
  type ParsedPayoutRow,
  type PayoutCardInfo,
  type PayoutMembershipInfo,
} from './payouts.rules';

const TODAY = new Date().toISOString().slice(0, 10);
const dayCell = (offsetDays: number) => {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
};

const m = (seq: number, outcome: PayoutMembershipInfo['outcome']): PayoutMembershipInfo => ({
  exportId: `e${seq}`,
  seq,
  code: exportCodeOf('DIW', seq),
  outcome,
  outcomeAt: outcome ? new Date() : null,
  amountPaise: 5000n,
  upiSnapshot: `shop${seq}@upi`,
});
const card = (over: Partial<PayoutCardInfo> = {}): PayoutCardInfo => ({
  id: 'c1',
  cardNumber: 'PL-AAAA2222',
  redemptionId: 'r1',
  ref: 'SC-DIW-000001',
  payoutStatus: 'EXPORTED',
  currentExportId: 'e1',
  amountPaise: 5000n,
  utr: null,
  payoutFailureReason: null,
  offPortalPaymentId: null,
  creditedSentAt: null,
  memberships: [m(1, null)],
  ...over,
});
const row = (over: Partial<ParsedPayoutRow> = {}): ParsedPayoutRow => ({
  rowNumber: 2,
  cardNumber: 'PL-AAAA2222',
  cardKey: 'PL-AAAA2222',
  ref: 'SC-DIW-000001',
  refKey: 'SC-DIW-000001',
  exportCode: '',
  statusRaw: 'PAID',
  utr: 'UTR000001',
  paidOnRaw: dayCell(-2),
  amountRaw: 50,
  reason: '',
  ...over,
});
const run = (rows: ParsedPayoutRow[], c: PayoutCardInfo | null = card(), utrInUse?: Map<string, { cardId: string; cardNumber: string }[]>) =>
  classifyPayoutRows(rows, new Map(c ? [[c.cardNumber, c]] : []), { campaignCode: 'DIW', todayKey: TODAY, utrInUse });

describe('export codes', () => {
  it('PAY-<campaign>-<seq> round-trips; another campaign / junk ⇒ null', () => {
    expect(exportCodeOf('DIW', 7)).toBe('PAY-DIW-7');
    expect(parseExportCode('pay-diw-7', 'DIW')).toBe(7);
    expect(parseExportCode('PAY-XYZ-7', 'DIW')).toBeNull();
    expect(parseExportCode('PAY-DIW-', 'DIW')).toBeNull();
    expect(parseExportCode('hello', 'DIW')).toBeNull();
  });
  it('export rows carry code, card, ref, outlet, UPI, amount and blank result columns', () => {
    const [r] = buildPayoutExportRows([{ exportCode: 'PAY-DIW-1', cardNumber: 'PL-1', ref: 'SC-1', outletCode: '1001', outletName: null, upi: 'a@b', amountPaise: 12345n, club: 'Gold' }]);
    expect(r).toMatchObject({ 'Export code': 'PAY-DIW-1', 'Card number': 'PL-1', 'Redemption ref': 'SC-1', 'UPI ID': 'a@b', 'Amount (₹)': 123.45, Status: '', UTR: '' });
  });
});

describe('parsePayoutSheet / parsePayoutStatus', () => {
  const sheet = (aoa: unknown[][]) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'P');
    return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  };
  it('reads the downloaded layout back (header aliases, blank rows counted)', () => {
    const p = parsePayoutSheet(
      sheet([
        ['Export code', 'Card number', 'Redemption ref', 'Amount (₹)', 'Status', 'UTR', 'Paid on', 'Failure reason'],
        ['PAY-DIW-1', 'pl-aaaa2222', 'sc-diw-000001', 50, 'Paid', 'U1', '01/12/2026', ''],
        ['', '', '', '', '', '', '', ''],
      ]),
    );
    expect(p.fileError).toBeNull();
    expect(p.blankRows).toBe(1);
    expect(p.rows[0]).toMatchObject({ rowNumber: 2, cardKey: 'PL-AAAA2222', refKey: 'SC-DIW-000001', exportCode: 'PAY-DIW-1', statusRaw: 'Paid' });
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it('a file without a Status / Amount column is refused whole', () => {
    expect(parsePayoutSheet(sheet([['Card number', 'Redemption ref', 'Amount']])).fileError).toMatch(/no "Status" column/);
    expect(parsePayoutSheet(sheet([['Card number', 'Redemption ref', 'Status']])).fileError).toMatch(/no "Amount/);
    expect(parsePayoutSheet(Buffer.from('nope')).fileError).toBeTruthy();
  });
  // 2026-12-03 (owner): the apply runs in the BACKGROUND (Downloads worker), so the limit is 50,000 rows; a realistic
  // file at the limit (as Excel saves it — zip-compressed) stays under the shared 10 MiB SPREADSHEET_UPLOAD_MAX_BYTES cap.
  it('50,000 data rows are read (a realistic compressed file under the 10 MiB upload cap); 50,001 are refused whole', () => {
    expect(PAYOUT_IMPORT_MAX_ROWS).toBe(50_000);
    const header = ['Export code', 'Card number', 'Redemption ref', 'Outlet ID', 'Outlet name', 'UPI ID', 'Amount (₹)', 'Club', 'Status', 'UTR', 'Paid on', 'Failure reason'];
    const line = (i: number) => [
      'PAY-DIWALI-12', `PL-${String(i).padStart(8, '0')}`, `SC-DIWALI-${String(i).padStart(6, '0')}`, `OUT${100000 + i}`, 'Shree Ganesh General Stores',
      `shop${i}@okhdfcbank`, 250, 'Gold', 'PAID', `UTR${String(i).padStart(12, '0')}`, '01/12/2026', '',
    ];
    const zipped = (aoa: unknown[][]) => {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'P');
      return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }));
    };
    const ok = zipped([header, ...Array.from({ length: 50_000 }, (_, i) => line(i))]);
    expect(ok.length).toBeLessThan(SPREADSHEET_UPLOAD_MAX_BYTES);
    const p = parsePayoutSheet(ok);
    expect(p.fileError).toBeNull();
    expect(p.rows).toHaveLength(50_000);
    const tooMany = zipped([['Card number', 'Redemption ref', 'Amount', 'Status'], ...Array.from({ length: 50_001 }, (_, i) => [`PL-${i}`, 'SC', 1, 'PAID'])]);
    expect(parsePayoutSheet(tooMany).fileError).toBe('The file has more than 50,000 rows — split it into smaller files.');
  }, 180_000);
  it('status words', () => {
    expect(parsePayoutStatus('paid')).toBe('PAID');
    expect(parsePayoutStatus('Success')).toBe('PAID');
    expect(parsePayoutStatus('FAILED')).toBe('FAILED');
    expect(parsePayoutStatus('returned')).toBe('RETURNED'); // owner 2026-12-03: its own word now
    expect(parsePayoutStatus('Rejected')).toBe('FAILED');
    expect(parsePayoutStatus('RETURN')).toEqual({ error: expect.stringMatching(/write PAID, FAILED or RETURNED/) }); // no new synonyms
    expect(parsePayoutStatus('')).toBeNull();
    expect(parsePayoutStatus('maybe')).toEqual({ error: expect.stringMatching(/not understood/) });
  });
});

describe('classifyPayoutRows — §5.2a allowed transitions', () => {
  it('EXPORTED → PAID on the open export (UTR + date required)', () => {
    const r = run([row()]);
    expect(r.skipped).toEqual([]);
    expect(r.apply).toEqual([expect.objectContaining({ action: 'PAY', exportId: 'e1', exportCode: 'PAY-DIW-1', utr: 'UTR000001', upiSnapshot: 'shop1@upi', paidAfterCredited: false })]);
  });
  it('EXPORTED → FAILED needs a reason (incl. "file not sent to bank")', () => {
    expect(run([row({ statusRaw: 'FAILED', utr: '', reason: '' })]).skipped[0].reason).toMatch(/needs a "Failure reason"/);
    const r = run([row({ statusRaw: 'FAILED', utr: '', reason: 'file not sent to bank' })]);
    expect(r.apply[0]).toMatchObject({ action: 'FAIL', exportId: 'e1', reason: 'file not sent to bank' });
  });
  it('PAID → FAILED is a bank return ONLY with status RETURNED (reason required) on the export it was paid from; the returned UTR travels with it', () => {
    const paid = card({ payoutStatus: 'PAID', utr: 'UTR000001', memberships: [{ ...m(1, 'PAID'), utr: 'UTR000001' }], offPortalPaymentId: 'op1' });
    expect(run([row({ statusRaw: 'RETURNED', reason: '' })], paid).skipped[0]).toMatchObject({ kind: 'REFUSED', reason: expect.stringMatching(/needs a "Failure reason"/) });
    const r = run([row({ statusRaw: 'Returned', reason: 'account closed' })], paid);
    expect(r.apply[0]).toMatchObject({ action: 'RETURN', exportId: 'e1', reason: 'account closed', offPortalPaymentId: 'op1', utr: 'UTR000001' });
  });
  it('Q3: a plain FAILED row on a PAID card is refused (with or without a reason, with or without the export code)', () => {
    const paid = card({ payoutStatus: 'PAID', utr: 'UTR000001', memberships: [m(1, 'PAID')], offPortalPaymentId: 'op1' });
    for (const over of [{ reason: 'account closed' }, { reason: '' }, { reason: 'x', exportCode: 'PAY-DIW-1' }]) {
      const r = run([row({ statusRaw: 'FAILED', ...over })], paid);
      expect(r.apply).toEqual([]);
      expect(r.skipped[0]).toMatchObject({ kind: 'REFUSED', reason: 'card is paid — write RETURNED if the bank sent the money back' });
    }
  });
  it('RETURNED on a card still in its open payment file reads as FAILED (nothing was paid yet)', () => {
    expect(run([row({ statusRaw: 'RETURNED', reason: 'bank returned' })]).apply[0]).toMatchObject({ action: 'FAIL', exportId: 'e1' });
  });
  it('re-export of a FAILED card: PAID with the export code matches the NEW open export', () => {
    const c = card({ memberships: [m(1, 'FAILED'), m(2, null)], currentExportId: 'e2' });
    const r = run([row({ exportCode: 'PAY-DIW-2' })], c);
    expect(r.apply[0]).toMatchObject({ action: 'PAY', exportId: 'e2', exportCode: 'PAY-DIW-2' });
  });
  it('Q2: blank Export code + the card was in MORE than one payment file ⇒ refused (every status); exactly one file ⇒ fine', () => {
    const c = card({ memberships: [m(1, 'FAILED'), m(2, null)], currentExportId: 'e2' });
    for (const over of [{}, { statusRaw: 'FAILED', reason: 'x' }, { statusRaw: 'RETURNED', reason: 'x' }]) {
      const r = run([row(over)], c);
      expect(r.apply).toEqual([]);
      expect(r.skipped[0]).toMatchObject({ kind: 'REFUSED', reason: expect.stringMatching(/^This card has been in more than one payment file — fill in the Export code/) });
    }
    expect(run([row()]).apply[0]).toMatchObject({ action: 'PAY' }); // one membership, no code ⇒ applied
  });
  it('paid after the credited message is applied and flagged (OQ-17), never refused', () => {
    const c = card({ creditedSentAt: new Date(), memberships: [m(1, 'FAILED'), m(2, null)] });
    const r = run([row({ exportCode: 'PAY-DIW-2' })], c);
    expect(r.apply[0].paidAfterCredited).toBe(true);
    expect(r.apply[0].notes.join(' ')).toMatch(/no second message/);
  });
});

describe('classifyPayoutRows — §5.2a refusals (each listed with its reason)', () => {
  it('unknown card / ref pair', () => {
    expect(run([row()], null).skipped[0]).toMatchObject({ kind: 'REFUSED', reason: expect.stringMatching(/not a card of this campaign/) });
    expect(run([row({ ref: 'SC-DIW-000999', refKey: 'SC-DIW-000999' })]).skipped[0].reason).toMatch(/not a card of this campaign/);
  });
  it('card NONE (never exported)', () => {
    const r = run([row()], card({ payoutStatus: 'NONE', memberships: [] }));
    expect(r.skipped[0].reason).toMatch(/not been put in a payment file/);
  });
  it('PAID → PAID with a different UTR is refused; the same UTR is "already done"', () => {
    const paid = card({ payoutStatus: 'PAID', utr: 'UTR000001', memberships: [m(1, 'PAID')] });
    expect(run([row({ utr: 'UTR000009' })], paid).skipped[0]).toMatchObject({ kind: 'REFUSED', reason: expect.stringMatching(/already paid with UTR UTR000001; this row has UTR UTR000009/) });
    expect(run([row({ utr: 'utr 000 001' })], paid).skipped[0]).toMatchObject({ kind: 'ALREADY_DONE' });
  });
  it('FAILED → PAID from an older export while the card sits in a newer open export ⇒ the exact two-export wording', () => {
    const c = card({ memberships: [m(1, 'FAILED'), m(2, null)], currentExportId: 'e2' });
    const r = run([row({ exportCode: 'PAY-DIW-1' })], c);
    expect(r.apply).toEqual([]);
    expect(r.skipped[0]).toMatchObject({ kind: 'REFUSED', code: 'TWO_EXPORTS', reason: twoExportsReason('PAY-DIW-1', 'PAY-DIW-2') });
    expect(r.skipped[0].reason).toBe('card is in two unreconciled exports (PAY-DIW-1 marked failed, PAY-DIW-2 open) — check the bank did not pay twice');
  });
  it('amount in the sheet ≠ card amount', () => {
    expect(run([row({ amountRaw: 500 })]).skipped[0].reason).toMatch(/is not this card’s amount/);
    expect(run([row({ amountRaw: '' })]).skipped[0].reason).toMatch(/Amount: Amount is required/);
  });
  it('Q7: a FAILED card marked PAID (no open export) WITHOUT a reason is a correction (no reason needed since 2026-12-03)', () => {
    const c = card({ payoutStatus: 'FAILED', memberships: [m(1, 'FAILED')], payoutFailureReason: 'file not sent' });
    const r = run([row()], c);
    expect(r.skipped).toEqual([]);
    expect(r.apply[0]).toMatchObject({ action: 'CORRECT', exportId: 'e1', reason: null });
    expect(r.apply[0].notes[0]).toBe('Correction: was FAILED in PAY-DIW-1 (file not sent), now PAID');
  });
  it('FAILED → PAID correction: UTR + date, no open export ⇒ CORRECT on the FAILED export, labelled (an optional reason is kept)', () => {
    const c = card({ payoutStatus: 'FAILED', memberships: [m(1, 'FAILED'), m(2, 'FAILED')], payoutFailureReason: 'timeout', currentExportId: 'e2' });
    const r = run([row({ reason: 'bank confirmed paid late', exportCode: 'PAY-DIW-2' })], c);
    expect(r.skipped).toEqual([]);
    expect(r.apply[0]).toMatchObject({ action: 'CORRECT', exportId: 'e2', exportCode: 'PAY-DIW-2', utr: 'UTR000001', reason: 'bank confirmed paid late', previousFailureReason: 'timeout' });
    expect(r.apply[0].notes[0]).toBe('Correction: was FAILED in PAY-DIW-2 (timeout), now PAID — reason: bank confirmed paid late');
    // Named older export (also FAILED) ⇒ that one.
    expect(run([row({ reason: 'x', exportCode: 'PAY-DIW-1' })], c).apply[0]).toMatchObject({ action: 'CORRECT', exportId: 'e1' });
    // UTR / date still required; amount must match; credited already sent ⇒ flagged.
    expect(run([row({ exportCode: 'PAY-DIW-2', utr: '' })], c).skipped[0].reason).toMatch(/needs the UTR/);
    expect(run([row({ exportCode: 'PAY-DIW-2', amountRaw: 51 })], c).skipped[0].reason).toMatch(/is not this card’s amount/);
    expect(run([row({ exportCode: 'PAY-DIW-2' })], { ...c, creditedSentAt: new Date() }).apply[0].paidAfterCredited).toBe(true);
  });
  it('FAILED → PAID while the card sits in a newer OPEN export ⇒ the two-exports refusal, even with a reason', () => {
    const c = card({ memberships: [m(1, 'FAILED'), m(2, null)], currentExportId: 'e2' });
    const r = run([row({ exportCode: 'PAY-DIW-1', reason: 'bank says paid' })], c);
    expect(r.apply).toEqual([]);
    expect(r.skipped[0]).toMatchObject({ code: 'TWO_EXPORTS', reason: twoExportsReason('PAY-DIW-1', 'PAY-DIW-2') });
  });
  it('a card an earlier upload of THIS file already changed is "already done", whatever its state now', () => {
    const c = card({ memberships: [m(1, 'FAILED'), m(2, null)], currentExportId: 'e2' });
    const r = classifyPayoutRows([row({ statusRaw: 'FAILED', reason: 'x' })], new Map([[c.cardNumber, c]]), {
      campaignCode: 'DIW',
      todayKey: TODAY,
      appliedFromThisFile: new Set(['c1']),
    });
    expect(r.apply).toEqual([]);
    expect(r.skipped[0]).toMatchObject({ kind: 'ALREADY_DONE', reason: expect.stringMatching(/earlier upload of this same file/) });
  });
  it('a card on two rows refuses both; missing UTR / date / bad status are refused; a date before 2015-04-01 is refused', () => {
    const r = run([row(), row({ rowNumber: 3 })]);
    expect(r.skipped.map((s) => s.rowNumber)).toEqual([2, 3]);
    expect(run([row({ utr: '' })]).skipped[0].reason).toMatch(/needs the UTR/);
    expect(run([row({ paidOnRaw: '' })]).skipped[0].reason).toMatch(/needs the "Paid on" date/);
    expect(run([row({ statusRaw: 'meh' })]).skipped[0].reason).toMatch(/not understood/);
    expect(run([row({ paidOnRaw: '31/03/2015' })]).skipped[0].reason).toMatch(/too old/);
  });
  it('Q5: a future paid date is NOT refused (owner 2026-12-03) — it is a preview warning', () => {
    const r = run([row({ paidOnRaw: dayCell(5) })]);
    expect(r.skipped).toEqual([]);
    expect(r.apply[0]).toMatchObject({ action: 'PAY' });
  });
  it('an export code of another campaign, or one the card was never in, is refused', () => {
    expect(run([row({ exportCode: 'PAY-XYZ-1' })]).skipped[0].reason).toMatch(/not a payment file of this campaign/);
    expect(run([row({ exportCode: 'PAY-DIW-5' })]).skipped[0].reason).toMatch(/never in PAY-DIW-5/);
  });
  it('no status ⇒ listed as "no status" (left as it is)', () => {
    const r = run([row({ statusRaw: '' })]);
    expect(r.noStatus).toEqual([{ rowNumber: 2, cardNumber: 'PL-AAAA2222' }]);
    expect(r.apply).toEqual([]);
  });
  it('FAILED for an older export that already failed is "already done"', () => {
    const c = card({ memberships: [m(1, 'FAILED'), m(2, null)] });
    expect(run([row({ statusRaw: 'FAILED', reason: 'x', exportCode: 'PAY-DIW-1' })], c).skipped[0]).toMatchObject({ kind: 'ALREADY_DONE' });
  });
});

describe('Q4 — UTR checks (owner 2026-12-03)', () => {
  it('format: at least 6 letters / digits after removing spaces; letters and digits only', () => {
    expect(utrFormatError('')).toMatch(/needs the UTR/);
    expect(utrFormatError('AB123')).toMatch(/at least 6 letters \/ digits/);
    expect(utrFormatError('AB-12345')).toMatch(/no other signs/);
    expect(utrFormatError('AB1234')).toBeNull();
    expect(run([row({ utr: 'UTR 1' })]).skipped[0].reason).toMatch(/is not a UTR/);
    // Spaces are removed and the UTR is upper-cased before every check / save.
    expect(run([row({ utr: 'abc 123 456' })]).apply[0].utr).toBe('ABC123456');
  });
  it('the same UTR on two PAID rows of the file refuses both rows', () => {
    const c2 = card({ id: 'c2', cardNumber: 'PL-BBBB3333', ref: 'SC-DIW-000002', redemptionId: 'r2' });
    const r = classifyPayoutRows(
      [row(), row({ rowNumber: 3, cardNumber: 'PL-BBBB3333', cardKey: 'PL-BBBB3333', ref: 'SC-DIW-000002', refKey: 'SC-DIW-000002', utr: 'utr000001' })],
      new Map([[card().cardNumber, card()], [c2.cardNumber, c2]]),
      { campaignCode: 'DIW', todayKey: TODAY },
    );
    expect(r.apply).toEqual([]);
    expect(r.skipped.map((s) => [s.rowNumber, s.reason])).toEqual([
      [2, expect.stringMatching(/UTR UTR000001 is on more than one row of this file \(rows 2, 3\)/)],
      [3, expect.stringMatching(/UTR UTR000001 is on more than one row of this file \(rows 2, 3\)/)],
    ]);
  });
  it('a UTR already recorded for a DIFFERENT card (live paid, this tenant) is refused; the card itself is fine', () => {
    const inUse = new Map([['UTR000001', [{ cardId: 'other', cardNumber: 'PL-ZZZZ9999' }]]]);
    expect(run([row()], card(), inUse).skipped[0]).toMatchObject({ kind: 'REFUSED', reason: expect.stringMatching(/already recorded for another card \(PL-ZZZZ9999, paid\)/) });
    const self = new Map([['UTR000001', [{ cardId: 'c1', cardNumber: 'PL-AAAA2222' }]]]);
    expect(run([row()], card(), self).apply[0]).toMatchObject({ action: 'PAY' });
    // Also for a FAILED → PAID correction.
    const failed = card({ payoutStatus: 'FAILED', memberships: [m(1, 'FAILED')] });
    expect(run([row()], failed, inUse).skipped[0].reason).toMatch(/already recorded for another card/);
  });
  it('the UTR of a payment the bank RETURNED for this same card can never mark it paid again (re-export or correction)', () => {
    const returned = { ...m(1, 'FAILED'), utr: 'UTR000001' };
    const reExported = card({ memberships: [returned, m(2, null)], currentExportId: 'e2' });
    expect(run([row({ exportCode: 'PAY-DIW-2' })], reExported).skipped[0]).toMatchObject({
      kind: 'REFUSED',
      reason: expect.stringMatching(/UTR UTR000001 is the payment of card PL-AAAA2222 that the bank RETURNED \(PAY-DIW-1\)/),
    });
    const corr = card({ payoutStatus: 'FAILED', memberships: [returned] });
    expect(run([row()], corr).skipped[0].reason).toMatch(/bank RETURNED/);
    expect(run([row({ utr: 'NEWUTR777' })], corr).apply[0]).toMatchObject({ action: 'CORRECT', utr: 'NEWUTR777' });
  });
  it('a returned UTR known only from the card history (a later correction overwrote the membership UTR) is still refused', () => {
    // E1: paid UTR000001 → RETURNED → corrected FAILED → PAID with UTR222222 → RETURNED again: the membership now holds UTR222222.
    const overwritten = { ...m(1, 'FAILED'), utr: 'UTR222222' };
    const c = card({ payoutStatus: 'FAILED', memberships: [overwritten], returnedUtrs: ['utr 000001'] });
    expect(run([row()], c).skipped[0]).toMatchObject({
      kind: 'REFUSED',
      reason: expect.stringMatching(/UTR UTR000001 is the payment of card PL-AAAA2222 that the bank RETURNED/),
    });
    expect(run([row({ utr: 'NEWUTR777' })], c).apply[0]).toMatchObject({ action: 'CORRECT', utr: 'NEWUTR777' });
  });
});

describe('Q5 — payoutDatesSummary (preview only, never a refusal)', () => {
  it('counts per day and per FY (IST); warns for a date before the file was created or in the future', () => {
    const created = new Date(Date.now() - 3 * 86_400_000);
    const mm = (seq: number, outcome: PayoutMembershipInfo['outcome']) => ({ ...m(seq, outcome), exportCreatedAt: created });
    const cards = new Map<string, PayoutCardInfo>();
    const mk = (i: number, over: Partial<PayoutCardInfo>) => {
      const c = card({ id: `c${i}`, cardNumber: `PL-${i}`, ref: `SC-${i}`, redemptionId: `r${i}`, ...over });
      cards.set(c.cardNumber, c);
      return row({ rowNumber: i + 1, cardNumber: `PL-${i}`, cardKey: `PL-${i}`, ref: `SC-${i}`, refKey: `SC-${i}`, utr: `UTR00000${i}` });
    };
    const rows = [
      { ...mk(1, { memberships: [mm(1, null)] }), paidOnRaw: dayCell(-1) },
      { ...mk(2, { memberships: [mm(1, null)] }), paidOnRaw: dayCell(-10) }, // before the file
      { ...mk(3, { memberships: [mm(1, null)] }), paidOnRaw: dayCell(4) }, // future
      { ...mk(4, { payoutStatus: 'FAILED', memberships: [mm(1, 'FAILED')] }), paidOnRaw: dayCell(-10) }, // correction, before its file
    ];
    const r = classifyPayoutRows(rows, cards, { campaignCode: 'DIW', todayKey: TODAY });
    expect(r.skipped).toEqual([]);
    const s = payoutDatesSummary(r.apply, TODAY);
    expect(s.byDay.reduce((n, d) => n + d.cards, 0)).toBe(4);
    expect(s.byDay.map((d) => d.day)).toEqual([...s.byDay.map((d) => d.day)].sort());
    expect(s.byFy.reduce((n, d) => n + d.cards, 0)).toBe(4);
    expect(s.byFy[0].fy).toMatch(/^\d{4}-\d{2}$/);
    expect(s.warnings.map((w) => [w.rowNumber, w.kind])).toEqual([[3, 'BEFORE_FILE'], [4, 'FUTURE'], [5, 'BEFORE_FILE']]);
    expect(s.warnings[0].text).toMatch(/Row 3 · PL-2: paid on .*, before payment file PAY-DIW-1 was created/);
  });
});

describe('creditedMessageDue (M9 / OQ-17)', () => {
  const s = { pending: 0, approved: 2, settled: 2, paid: 1, notified: false };
  it('due only with no PENDING, every APPROVED card settled, ≥ 1 PAID, not yet notified', () => {
    expect(creditedMessageDue(s)).toBe(true);
    expect(creditedMessageDue({ ...s, pending: 1 })).toBe(false);
    expect(creditedMessageDue({ ...s, settled: 1 })).toBe(false);
    expect(creditedMessageDue({ ...s, paid: 0 })).toBe(false);
    expect(creditedMessageDue({ ...s, notified: true })).toBe(false);
    expect(creditedMessageDue({ ...s, approved: 0, settled: 0, paid: 0 })).toBe(false);
  });
});
