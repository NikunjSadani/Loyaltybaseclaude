/**
 * WP-B5b recorder — the paths that never touch the register (the DB paths are proven in test/scratch-tds.e2e-spec.ts).
 */
import { invalidateOffPortalPresence } from '../../off-portal-payments/off-portal-presence';
import { resolvePortalOutlets } from '../../off-portal-payments/off-portal-payments.service';
import { ScratchPartProblemError } from '../payouts/scratch-payout-hook';
import { ScratchOffPortalRecorder } from './off-portal-recorder.service';

jest.mock('../../off-portal-payments/off-portal-presence', () => ({ invalidateOffPortalPresence: jest.fn() }));
jest.mock('../../off-portal-payments/off-portal-payments.service', () => ({
  resolvePortalOutlets: jest.fn(),
  prefetchVoidTdsDeductions: jest.fn(),
  voidOffPortalPaymentTx: jest.fn(),
}));

describe('ScratchOffPortalRecorder (B5b)', () => {
  const rec = new ScratchOffPortalRecorder();
  const ctx = { tx: { $executeRaw: jest.fn() }, clientId: 't1', campaign: { id: 'k', code: 'C' }, importId: 'i', file: { fileName: 'f', fileKey: null, fileSha256: 's', rowsInFile: 0 }, actorUserId: 'u', offPortalUploadId: null, part: { index: 1, of: 1 } } as never;

  it('a file with only failures says nothing about 194R; nothing paid / returned ⇒ no DB work', async () => {
    expect(await rec.previewNotes({}, { clientId: 't1', campaign: { id: 'k', code: 'C' }, paid: [], returned: [] })).toEqual([]);
    expect(await rec.onPaid(ctx, [])).toEqual({ offPortalUploadId: null, recorded: { cards: 0, paise: 0n }, notes: [] });
    expect(await rec.onBankReturn(ctx, [])).toEqual({ voided: 0, noRow: 0, notes: [] });
    expect((ctx as { tx: { $executeRaw: jest.Mock } }).tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('a bank return with no register row (paid before 194R recording) voids nothing and says so', async () => {
    const preview = await rec.previewNotes({ offPortalPayment: { findMany: jest.fn(async () => []) } }, {
      clientId: 't1', campaign: { id: 'k', code: 'C' }, paid: [], returned: [{ cardId: 'c1', amountPaise: 500n, offPortalPaymentId: null }],
    });
    expect(preview).toEqual([
      '194R: 0 prizes (₹0.00) will be recorded in Off-portal payments with TDS method not yet recorded; 0 register rows will be voided; 0 already voided.',
      '1 bank-returned card has no 194R row to void (paid before 194R recording) — nothing is voided for it.',
    ]);
    const r = await rec.onBankReturn(ctx, [{ cardId: 'c1', cardNumber: 'PL-1', redemptionId: 'r', ref: 'SC', exportId: 'e', exportCode: 'PAY-C-1', amountPaise: 500n, reason: 'closed', rowNumber: 2, offPortalPaymentId: null }]);
    // Counts only (B2 sums the import parts into one "no row to void" line).
    expect(r).toEqual({ voided: 0, noRow: 1, notes: [] });
  });

  describe('Q6 (owner 2026-12-03): a refusal names the problem card(s) with the exact reason (structured)', () => {
    const paidCard = (n: number, outlet: string) => ({
      cardId: `c${n}`, cardNumber: `PL-${n}`, redemptionId: 'r', ref: 'SC', exportId: 'e', exportCode: 'PAY-C-1', amountPaise: 500n, upi: 'a@b', utr: `UTR00000${n}`, paidDay: '2026-12-01', rowNumber: n + 1,
    });
    const dbCard = (n: number, outlet: string, payoutStatus = 'PAID') => ({
      id: `c${n}`, cardNumber: `PL-${n}`, payoutStatus, offPortalPaymentId: null,
      redemption: { outletMobile: '9876543210', outlet: { outletCode: outlet, outletCodeKey: outlet.toUpperCase(), name: null } },
    });
    const txWith = (cards: unknown[]) =>
      ({ ...(ctx as { tx: object }), tx: { $executeRaw: jest.fn(), $queryRaw: jest.fn(async () => []), scratchCard: { findMany: jest.fn(async () => cards) } } }) as never;

    it('an ambiguous portal outlet code ⇒ ScratchPartProblemError naming ONLY the cards of that outlet', async () => {
      (resolvePortalOutlets as jest.Mock).mockResolvedValueOnce(new Map([['AMB1', [{}, {}]], ['OK1', []]]));
      const c = txWith([dbCard(1, 'Amb1'), dbCard(2, 'OK1')]);
      const err = await rec.onPaid(c, [paidCard(1, 'Amb1'), paidCard(2, 'OK1')]).catch((e) => e);
      expect(err).toBeInstanceOf(ScratchPartProblemError);
      expect(err.getStatus()).toBe(422);
      expect(err.problems).toEqual([{ cardNumber: 'PL-1', reason: expect.stringMatching(/^194R: Outlet ID "Amb1" matches 2 portal outlets that differ only in upper \/ lower case/) }]);
      expect(err.message).toMatch(/Nothing in this part was applied/);
    });
    it('a NO-ID outlet (owner 2026-12-08, record now / carry over) is recorded under its internal reference NOID-<id>, never a blank code', async () => {
      (resolvePortalOutlets as jest.Mock).mockClear();
      (resolvePortalOutlets as jest.Mock).mockResolvedValueOnce(new Map([['NOID-O9', [{}, {}]]]));
      const blank = { id: 'c1', cardNumber: 'PL-1', payoutStatus: 'PAID', offPortalPaymentId: null, redemption: { outletMobile: '9876543210', outlet: { id: 'o9', outletCode: '', outletCodeKey: '~NO-ID~abc', name: 'Ravi' } } };
      const err = await rec.onPaid(txWith([blank]), [paidCard(1, '')]).catch((e) => e);
      expect((resolvePortalOutlets as jest.Mock).mock.calls[0][2]).toEqual(['NOID-O9']);
      expect(err.problems[0].reason).toMatch(/Outlet ID "NOID-o9"/);
    });
    it('a card that is no longer paid-and-unrecorded ⇒ named', async () => {
      const c = txWith([dbCard(1, 'X1', 'EXPORTED'), dbCard(2, 'X2')]);
      const err = await rec.onPaid(c, [paidCard(1, 'X1'), paidCard(2, 'X2')]).catch((e) => e);
      expect(err).toBeInstanceOf(ScratchPartProblemError);
      expect(err.problems).toEqual([{ cardNumber: 'PL-1', reason: expect.stringMatching(/not paid-and-unrecorded/) }]);
    });
  });

  it('afterCommit invalidates the off-portal presence cache for the tenant', async () => {
    await rec.afterCommit('t1');
    expect(invalidateOffPortalPresence).toHaveBeenCalledWith('t1');
  });
});
