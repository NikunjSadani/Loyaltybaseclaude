/**
 * 194R "record now, carry over" (owner 2026-12-08 + both audits): NOID-<id> register rows + payee move to the real
 * Outlet ID inside the ID-assignment transaction, under the register lock, batched across outlets. Only CURRENT-FY rows
 * are re-checked against the portal (PAN, on-portal, register PAN flags + NAME_DIFFERS; panNumber = filePan ??
 * portalPan); earlier-FY rows only re-keyed; key-dependent flags dropped on every move. No money field is ever written.
 * Rows with TDS already worked out are reported. Full snapshot + actor in the audit. Undo follows the same FY rule and
 * never takes a payee away from rows still using it.
 */
import { carryOverManyNoIdTds, carryOverNoIdTds, fyQuarterOf, noIdTdsTotals, registerPanFlags, undoCarryOverTds } from './scratch-tds-carry-over';
import { registerLockKey } from './off-portal-recorder.service';
import { financialYear } from '../../tds/tds.helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const NOW = new Date();
const FY = financialYear(NOW);
const thisFyDay = new Date(Math.max(FY.start.getTime() + 86_400_000, NOW.getTime() - 86_400_000));
const lastFyDay = new Date(FY.start.getTime() - 40 * 86_400_000);
const ROW = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  outletCode: 'NOID-clnew01',
  outletCodeKey: 'NOID-CLNEW01',
  outletName: 'Shop',
  panNumber: null,
  portalPan: null,
  filePan: null,
  onPortalAtUpload: false,
  flags: ['SCRATCH_PRIZE', 'TDS_METHOD_PENDING', 'NEW_PAYEE', 'NO_PAN', 'POSSIBLE_DUPLICATE'],
  paymentDate: thisFyDay,
  amountPaise: 50_000n,
  tdsMethodology: null,
  ...over,
});
const PAYEE = { id: 'p-ref', outletCode: 'NOID-clnew01', outletCodeKey: 'NOID-CLNEW01', name: 'Ravi Kirana', phone: '9876543210', panNumber: null, bankAccountNumber: null, ifsc: null, upiId: 'ravi@upi', createdById: 'u-g' };
function tx(over: { rows?: unknown[]; payees?: unknown[]; portal?: unknown[] } = {}) {
  return {
    $executeRaw: jest.fn(async () => 1),
    outlet: { findMany: jest.fn(async () => over.portal ?? []) },
    offPortalPayment: {
      findMany: jest.fn(async ({ where }: any) =>
        (over.rows ?? []).filter((r: any) =>
          where.id?.in
            ? where.id.in.includes(r.id) && (typeof where.outletCodeKey !== 'string' || where.outletCodeKey === r.outletCodeKey)
            : (where.outletCodeKey?.in ?? [where.outletCodeKey]).includes(r.outletCodeKey),
        ),
      ),
      updateMany: jest.fn(async ({ where }: any) => ({ count: where.id.in?.length ?? 1 })),
      count: jest.fn(async () => 0),
    },
    offPortalPayee: {
      findMany: jest.fn(async ({ where }: any) => (over.payees ?? []).filter((p: any) => where.outletCodeKey.in.includes(p.outletCodeKey))),
      findUnique: jest.fn(async ({ where }: any) => (over.payees ?? []).find((p: any) => p.outletCodeKey === where.clientId_outletCodeKey.outletCodeKey) ?? null),
      update: jest.fn(async () => ({})),
      delete: jest.fn(async () => ({})),
      createMany: jest.fn(async () => ({ count: 1 })),
    },
    scratchCard: { findMany: jest.fn(async () => []) },
    auditLog: { create: jest.fn(async () => ({})), createMany: jest.fn(async () => ({ count: 1 })) },
  } as any;
}
const args = { clientId: 'pladis', campaignId: 'c1', outletId: 'clnew01', newCode: 'ab12', actorId: 'u-ho', actorRole: 'CLIENT_ADMIN', assumed: false, uploadId: 'up1', now: NOW };
const portalOutlet = (pan: string | null, code = 'AB12', name = 'Shop') => ({ outletCode: code, name, partner: { id: 'cp1', panNumber: pan, businessName: name, ownerName: 'O' } });
const dataOf = (t: any, id: string) => t.offPortalPayment.updateMany.mock.calls.find((c: any) => c[0].where.id?.in?.includes(id))?.[0].data;
const auditOf = (t: any, i = 0) => t.auditLog.createMany.mock.calls[0][0].data[i];

describe('registerPanFlags (the register upload rules)', () => {
  it('portal PAN, no PAN, file PAN only (owner record with no PAN), mismatch, new payee', () => {
    expect(registerPanFlags({ onPortal: true, ownerExists: true, filePan: null, portalPan: 'P1' })).toEqual(['PORTAL_PAN_USED']);
    expect(registerPanFlags({ onPortal: false, ownerExists: false, filePan: null, portalPan: null })).toEqual(['NEW_PAYEE', 'NO_PAN']);
    expect(registerPanFlags({ onPortal: true, ownerExists: true, filePan: 'F1', portalPan: null })).toEqual(['FILE_PAN_ONLY']);
    expect(registerPanFlags({ onPortal: true, ownerExists: false, filePan: 'F1', portalPan: null })).toEqual([]); // no owner record
    expect(registerPanFlags({ onPortal: true, ownerExists: true, filePan: 'F1', portalPan: 'P1' })).toEqual(['PAN_MISMATCH']);
  });
  it('quarters in IST', () => {
    expect(fyQuarterOf(new Date('2026-04-01T00:00:00+05:30'))).toBe('Q1');
    expect(fyQuarterOf(new Date('2026-12-31T23:00:00+05:30'))).toBe('Q3');
    expect(fyQuarterOf(new Date('2027-03-31T23:59:00+05:30'))).toBe('Q4');
  });
});

describe('carryOverNoIdTds / carryOverManyNoIdTds', () => {
  it('portal outlet WITH a PAN: current-FY rows re-checked (PAN, on-portal, flags, NAME_DIFFERS), earlier-FY rows only re-keyed; key flags dropped; batched; payee dropped + snapshotted; actor in the audit', async () => {
    const t = tx({
      rows: [ROW('r1'), ROW('r2', { outletName: 'Totally Different' }), ROW('r-old', { paymentDate: lastFyDay, panNumber: 'OLDPAN', flags: ['SCRATCH_PRIZE', 'NO_PAN', 'DUPLICATE'] })],
      payees: [PAYEE],
      portal: [portalOutlet('abcde1234f')],
    });
    const res = await carryOverNoIdTds(t, args);
    expect(t.$executeRaw.mock.calls[0][1]).toBe(registerLockKey('pladis'));
    expect(dataOf(t, 'r1')).toEqual({ outletCode: 'AB12', outletCodeKey: 'AB12', onPortalAtUpload: true, portalPan: 'ABCDE1234F', panNumber: 'ABCDE1234F', flags: ['SCRATCH_PRIZE', 'TDS_METHOD_PENDING', 'PORTAL_PAN_USED'] });
    expect(dataOf(t, 'r2').flags).toEqual(['SCRATCH_PRIZE', 'TDS_METHOD_PENDING', 'PORTAL_PAN_USED', 'NAME_DIFFERS']);
    expect(dataOf(t, 'r-old')).toEqual({ outletCode: 'ab12', outletCodeKey: 'AB12', flags: ['SCRATCH_PRIZE', 'NO_PAN'] }); // earlier FY: PAN kept; DUPLICATE dropped
    for (const c of t.offPortalPayment.updateMany.mock.calls) {
      for (const k of ['amountPaise', 'tdsSection', 'tdsMethodology', 'paymentDate', 'voidedAt', 'utr']) expect(c[0].data).not.toHaveProperty(k);
      expect(c[0].where.clientId).toBe('pladis');
    }
    expect(res).toMatchObject({ registerRows: 3, movedAmountPaise: '150000', payee: 'DROPPED_ON_PORTAL', pan: 'PORTAL_PAN', onPortal: true, portalOutletCode: 'AB12', portalPan: 'ABCDE1234F' });
    expect(res.fys.find((f) => f.fy === FY.fyLabel)).toMatchObject({ rows: 2, panReChecked: true });
    expect(res.fys.find((f) => f.fy !== FY.fyLabel)).toMatchObject({ rows: 1, panReChecked: false });
    expect(t.offPortalPayee.delete).toHaveBeenCalledWith({ where: { id: 'p-ref' } });
    const audit = auditOf(t);
    expect(audit).toMatchObject({ entityType: 'ScratchOutletTdsCarryOver', entityId: 'clnew01', metadata: { clientId: 'pladis', uploadId: 'up1', actorRole: 'CLIENT_ADMIN', assumed: false } });
    expect(audit.oldValues.rows.map((r: any) => [r.id, r.panNumber])).toEqual([['r1', null], ['r2', null], ['r-old', 'OLDPAN']]);
    expect(audit.oldValues.rows[2].flags).toContain('DUPLICATE');
    expect(audit.oldValues.payee).toMatchObject({ name: 'Ravi Kirana', upiId: 'ravi@upi' });
    expect(audit.newValues).toMatchObject({ kind: 'ID_GIVEN', portalPan: 'ABCDE1234F', onPortal: true, portalOutletCode: 'AB12', amountsChanged: false });
    expect(audit.newValues.storedSpellings.sort()).toEqual(['AB12', 'ab12']);
  });

  it('S5: rows whose TDS was already worked out are counted and reported (₹), never redone', async () => {
    const t = tx({ rows: [ROW('r1', { tdsMethodology: 'DEDUCT' }), ROW('r2')] });
    const res = await carryOverNoIdTds(t, args);
    expect(res.alreadyWorkedOut).toEqual({ rows: 1, amountPaise: '50000' });
    expect(auditOf(t).newValues.alreadyWorkedOut).toEqual({ rows: 1, amountPaise: '50000' });
  });

  it('S1: a FILE PAN is kept (panNumber = filePan ?? portalPan) with the register flag for it', async () => {
    const t = tx({ rows: [ROW('r1', { filePan: 'FFFFF1111F' })], portal: [portalOutlet('abcde1234f')] });
    await carryOverNoIdTds(t, args);
    expect(dataOf(t, 'r1')).toMatchObject({ panNumber: 'FFFFF1111F', portalPan: 'ABCDE1234F', flags: ['SCRATCH_PRIZE', 'TDS_METHOD_PENDING', 'PAN_MISMATCH'] });
  });

  it('not on the portal: PAN none, payee moved to the real ID', async () => {
    const t = tx({ rows: [ROW('r1')], payees: [PAYEE] });
    await expect(carryOverNoIdTds(t, args)).resolves.toMatchObject({ registerRows: 1, payee: 'MOVED', pan: 'NO_PAN', onPortal: false, portalOutletCode: null });
    expect(dataOf(t, 'r1')).toMatchObject({ outletCode: 'ab12', panNumber: null, onPortalAtUpload: false, flags: ['SCRATCH_PRIZE', 'TDS_METHOD_PENDING', 'NEW_PAYEE', 'NO_PAN'] });
    expect(t.offPortalPayee.update).toHaveBeenCalledWith({ where: { id: 'p-ref' }, data: { outletCode: 'ab12', outletCodeKey: 'AB12' } });
  });

  it('ambiguous portal codes: rows only re-keyed, no PAN; the orphaned NOID payee is snapshotted + dropped (N3); loud', async () => {
    const t = tx({ rows: [ROW('r1')], payees: [PAYEE], portal: [portalOutlet('abcde1234f'), portalOutlet('xyzab9876c', 'ab12')] });
    const res = await carryOverNoIdTds(t, args);
    expect(res).toMatchObject({ payee: 'DROPPED_AMBIGUOUS', pan: 'AMBIGUOUS', onPortal: false, ambiguous: expect.stringMatching(/matches 2 portal outlets/) });
    expect(dataOf(t, 'r1')).toEqual({ outletCode: 'ab12', outletCodeKey: 'AB12', flags: ['SCRATCH_PRIZE', 'TDS_METHOD_PENDING', 'NEW_PAYEE', 'NO_PAN'] });
    expect(t.offPortalPayee.delete).toHaveBeenCalledWith({ where: { id: 'p-ref' } });
    expect(auditOf(t).oldValues.payee).toMatchObject({ upiId: 'ravi@upi' });
  });

  it('S5: the real ID already has a payee ⇒ kept; its EMPTY fields filled from ours, differing fields listed; payeeUnderIdBefore snapshotted', async () => {
    const real = { ...PAYEE, id: 'p-real', outletCode: 'ab12', outletCodeKey: 'AB12', name: 'Real Shop', phone: null, upiId: 'real@upi' };
    const t = tx({ rows: [ROW('r1')], payees: [PAYEE, real] });
    const res = await carryOverNoIdTds(t, args);
    expect(res).toMatchObject({ payee: 'KEPT_EXISTING', payeeFilled: { phone: '9876543210' }, payeeDiffers: ['upiId'] });
    expect(t.offPortalPayee.update).toHaveBeenCalledWith({ where: { id: 'p-real' }, data: { phone: '9876543210' } });
    expect(t.offPortalPayee.delete).toHaveBeenCalledWith({ where: { id: 'p-ref' } });
    expect(auditOf(t).oldValues.payeeUnderIdBefore).toMatchObject({ name: 'Real Shop', upiId: 'real@upi' });
  });

  it('S1: each row snapshot records whether it was re-checked and what PAN it wrote', async () => {
    const t = tx({ rows: [ROW('r1'), ROW('r-old', { paymentDate: lastFyDay })], portal: [portalOutlet('abcde1234f')] });
    await carryOverNoIdTds(t, args);
    const rows = auditOf(t).oldValues.rows;
    expect(rows[0]).toMatchObject({ id: 'r1', reChecked: true, wrote: { panNumber: 'ABCDE1234F', portalPan: 'ABCDE1234F', onPortalAtUpload: true } });
    expect(rows[1]).toMatchObject({ id: 'r-old', reChecked: false, wrote: null });
    expect(auditOf(t).oldValues.payeeUnderIdBefore).toBeNull();
  });

  it('S6 batch: two outlets → ONE portal resolve, ONE row read, ONE payee read, ONE auditLog.createMany', async () => {
    const t = tx({ rows: [ROW('r1'), ROW('r9', { outletCodeKey: 'NOID-CLNEW02', outletCode: 'NOID-clnew02' })] });
    const res = await carryOverManyNoIdTds(t, { ...args, items: [{ outletId: 'clnew01', newCode: 'ab12' }, { outletId: 'clnew02', newCode: 'cd34' }] });
    expect(res.map((r) => r.registerRows)).toEqual([1, 1]);
    expect(t.outlet.findMany).toHaveBeenCalledTimes(1);
    expect(t.offPortalPayment.findMany).toHaveBeenCalledTimes(1);
    expect(t.offPortalPayee.findMany).toHaveBeenCalledTimes(1);
    expect(t.auditLog.createMany).toHaveBeenCalledTimes(1);
    expect(t.auditLog.createMany.mock.calls[0][0].data.map((d: any) => d.entityId)).toEqual(['clnew01', 'clnew02']);
    expect(t.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('nothing recorded yet: nothing written, ID assignment still audited; no items ⇒ no lock, no write', async () => {
    const t = tx();
    await expect(carryOverNoIdTds(t, args)).resolves.toMatchObject({ registerRows: 0, payee: 'NONE', fys: [] });
    expect(t.offPortalPayment.updateMany).not.toHaveBeenCalled();
    expect(t.auditLog.createMany).toHaveBeenCalledTimes(1);
    const none = tx();
    await expect(carryOverManyNoIdTds(none, { ...args, items: [] })).resolves.toEqual([]);
    expect(none.$executeRaw).not.toHaveBeenCalled();
  });

  it('noIdTdsTotals: rows + ₹ per no-ID outlet (preview warning)', async () => {
    const t = tx();
    t.offPortalPayment.findMany = jest.fn(async () => [{ outletCodeKey: 'NOID-CLNEW01', amountPaise: 100n }, { outletCodeKey: 'NOID-CLNEW01', amountPaise: 50n }]);
    expect((await noIdTdsTotals(t, 'pladis', ['clnew01'])).get('clnew01')).toEqual({ rows: 2, amountPaise: 150n });
  });
});

describe('undoCarryOverTds', () => {
  const rowsSnap = [
    { id: 'r1', outletCode: 'NOID-clnew01', outletCodeKey: 'NOID-CLNEW01', panNumber: null, portalPan: null, onPortalAtUpload: false, flags: ['SCRATCH_PRIZE', 'NEW_PAYEE', 'NO_PAN'], reChecked: true, wrote: { panNumber: 'P', portalPan: 'P', onPortalAtUpload: true } },
    { id: 'r-old', outletCode: 'NOID-clnew01', outletCodeKey: 'NOID-CLNEW01', panNumber: 'OLDPAN', portalPan: null, onPortalAtUpload: false, flags: ['X', 'DUPLICATE'], reChecked: false, wrote: null },
    { id: 'r2', outletCode: 'NOID-clnew01', outletCodeKey: 'NOID-CLNEW01', panNumber: null, portalPan: null, onPortalAtUpload: false, flags: [], reChecked: true, wrote: null },
  ];
  const carryOver = (payee: string, payeeUnderIdBefore: unknown = null, extra: Record<string, unknown> = {}) => ({
    id: 'a1',
    createdAt: new Date(NOW.getTime() - 3_600_000),
    oldValues: { rows: rowsSnap, payee: { ...PAYEE, id: undefined }, payeeUnderIdBefore },
    newValues: { kind: 'ID_GIVEN', outletCode: 'ab12', outletCodeKey: 'AB12', payee, ...extra },
  });
  const live = [
    ROW('r1', { outletCode: 'AB12', outletCodeKey: 'AB12', panNumber: 'HANDFIX1', portalPan: 'P', onPortalAtUpload: true, flags: ['PORTAL_PAN_USED'], tdsMethodology: 'DEDUCT' }),
    ROW('r-old', { outletCode: 'ab12', outletCodeKey: 'AB12', paymentDate: lastFyDay, panNumber: 'OLDPAN' }),
    ROW('r2', { outletCodeKey: 'XX' }), // changed since
    ROW('r9', { outletCode: 'AB12', outletCodeKey: 'AB12', panNumber: 'P', portalPan: 'P', onPortalAtUpload: true, flags: ['SCRATCH_PRIZE', 'PORTAL_PAN_USED'] }),
  ];
  const undo = (t: any, co: any) =>
    undoCarryOverTds(t, { clientId: 'pladis', campaignId: 'c1', outletId: 'clnew01', actorId: 'u-g', actorRole: 'GIFSY_ADMIN', assumed: true, reason: 'wrong ID given', carryOver: co, now: NOW });

  it('S1/S2: restores EXACTLY what the carry-over wrote (re-checked: PAN + flags; re-keyed: key + flags); hand-fixed PAN listed; later rows back to NOID; S3 already-worked-out reported; audited', async () => {
    const t = tx({ rows: live });
    t.scratchCard.findMany = jest.fn(async () => [{ offPortalPaymentId: 'r1' }, { offPortalPaymentId: 'r9' }]);
    const res = await undo(t, carryOver('DROPPED_ON_PORTAL'));
    expect(res).toMatchObject({ restoredRows: 2, notRestored: ['r2'], laterRows: 1, payee: 'RESTORED', rowsLeftUnderId: 0, handFixedOverwritten: ['r1'], alreadyWorkedOut: { rows: 1, amountPaise: '50000' } });
    expect(dataOf(t, 'r1')).toEqual({ outletCode: 'NOID-clnew01', outletCodeKey: 'NOID-CLNEW01', panNumber: null, portalPan: null, onPortalAtUpload: false, flags: ['SCRATCH_PRIZE', 'NEW_PAYEE', 'NO_PAN'] });
    expect(dataOf(t, 'r-old')).toEqual({ outletCode: 'NOID-clnew01', outletCodeKey: 'NOID-CLNEW01', flags: ['X', 'DUPLICATE'] });
    expect(dataOf(t, 'r9')).toEqual({ outletCode: 'NOID-clnew01', outletCodeKey: 'NOID-CLNEW01', onPortalAtUpload: false, portalPan: null, panNumber: null, flags: ['SCRATCH_PRIZE', 'NEW_PAYEE', 'NO_PAN'] });
    expect(t.offPortalPayee.createMany.mock.calls[0][0].data[0]).toMatchObject({ clientId: 'pladis', outletCodeKey: 'NOID-CLNEW01', name: 'Ravi Kirana' });
    expect(res.notes.join(' ')).toMatch(/changed by hand/);
    expect(res.notes.join(' ')).toMatch(/already had TDS worked out/);
    const audit = t.auditLog.create.mock.calls[0][0].data;
    expect(audit).toMatchObject({ entityType: 'ScratchOutletTdsCarryOverUndo', metadata: { carryOverAuditId: 'a1', actorRole: 'GIFSY_ADMIN', assumed: true }, newValues: { alreadyWorkedOut: { rows: 1 }, handFixedOverwritten: ['r1'] } });
    expect(audit.oldValues.rows.map((r: any) => [r.id, r.panNumber])).toEqual([['r1', 'HANDFIX1'], ['r-old', 'OLDPAN'], ['r9', 'P']]);
  });

  it("B1: NONE + later rows + a payee ALREADY under the ID before the carry-over ⇒ that shop's payee is LEFT ALONE (never copied / moved / stripped), loud", async () => {
    const other = { ...PAYEE, id: 'p-y', outletCode: 'ab12', outletCodeKey: 'AB12', name: 'Real Shop', upiId: 'real@upi', createdAt: new Date(0) };
    const t = tx({ rows: live, payees: [other] });
    t.scratchCard.findMany = jest.fn(async () => [{ offPortalPaymentId: 'r9' }]);
    const res = await undo(t, carryOver('NONE', { ...other, id: undefined }));
    expect(res.payee).toBe('LEFT_ALONE');
    expect(t.offPortalPayee.update).not.toHaveBeenCalled();
    expect(t.offPortalPayee.delete).not.toHaveBeenCalled();
    expect(t.offPortalPayee.createMany).not.toHaveBeenCalled();
    expect(res.notes.join(' ')).toMatch(/not provably this outlet's — it was left alone/);
  });

  it("B1: no payee before, one created AFTER the carry-over with THIS outlet's UPI ⇒ ours: moved back to NOID", async () => {
    const created = { ...PAYEE, id: 'p-y', outletCode: 'ab12', outletCodeKey: 'AB12', upiId: 'RAVI@upi', createdAt: new Date(NOW.getTime() - 60_000) };
    const t = tx({ rows: live, payees: [created] });
    t.scratchCard.findMany = jest.fn(async () => [{ offPortalPaymentId: 'r9' }]);
    t.scratchOutlet = { findFirst: jest.fn(async () => ({ name: 'Ravi Kirana', upiId: 'ravi@upi', boundMobile: '9876543210' })) };
    const res = await undo(t, carryOver('NONE', null));
    expect(res.payee).toBe('MOVED_BACK');
    expect(t.offPortalPayee.update).toHaveBeenCalledWith({ where: { id: 'p-y' }, data: { outletCode: 'NOID-clnew01', outletCodeKey: 'NOID-CLNEW01' } });
  });

  it("S4: a MOVED payee with other rows still under the ID ⇒ copied back, kept, and a loud still-holds-the-new-outlet-details note", async () => {
    const yPayee = { ...PAYEE, id: 'p-y', outletCode: 'ab12', outletCodeKey: 'AB12', createdAt: new Date() };
    const busy = tx({ rows: live, payees: [yPayee] });
    busy.offPortalPayment.count = jest.fn(async () => 3);
    const r1 = await undo(busy, carryOver('MOVED'));
    expect(r1).toMatchObject({ payee: 'COPIED_BACK', rowsLeftUnderId: 3 });
    expect(busy.offPortalPayee.update).not.toHaveBeenCalled();
    expect(busy.offPortalPayee.createMany.mock.calls[0][0].data[0]).toMatchObject({ outletCodeKey: 'NOID-CLNEW01', upiId: 'ravi@upi' });
    expect(r1.notes.join(' ')).toMatch(/payee under Outlet ID ab12 still holds the new outlet's details .* Check it before the next payout/);
    expect(busy.auditLog.create.mock.calls[0][0].data.newValues.notes.join(' ')).toMatch(/still holds/);
    const free = tx({ rows: live, payees: [yPayee] });
    const r2 = await undo(free, carryOver('MOVED'));
    expect(r2).toMatchObject({ payee: 'MOVED_BACK', rowsLeftUnderId: 0 });
  });

  it("S5 undo: fields the carry-over filled into the real shop's payee are emptied again (only if unchanged)", async () => {
    const real = { ...PAYEE, id: 'p-real', outletCode: 'ab12', outletCodeKey: 'AB12', phone: '9876543210', ifsc: 'HDFC0001', createdAt: new Date(0) };
    const t = tx({ rows: live, payees: [real] });
    await undo(t, carryOver('KEPT_EXISTING', { ...real, id: undefined, phone: null }, { payeeFilled: { phone: '9876543210', ifsc: 'OTHER' } }));
    expect(t.offPortalPayee.update).toHaveBeenCalledWith({ where: { id: 'p-real' }, data: { phone: null } });
  });

  it("SF1 scenario A: wrong ID, then the REAL shop's register upload changed the payee under the ID ⇒ NOID payee re-created from the SNAPSHOT, the shop's payee left alone, loud", async () => {
    const realNow = { ...PAYEE, id: 'p-y', outletCode: 'ab12', outletCodeKey: 'AB12', name: 'Real Shop', upiId: 'real@upi', createdAt: new Date() };
    const t = tx({ rows: live, payees: [realNow] });
    const res = await undo(t, carryOver('MOVED'));
    expect(res.payee).toBe('COPIED_BACK');
    expect(t.offPortalPayee.update).not.toHaveBeenCalled();
    expect(t.offPortalPayee.delete).not.toHaveBeenCalled();
    expect(t.offPortalPayee.createMany.mock.calls[0][0].data[0]).toMatchObject({ outletCodeKey: 'NOID-CLNEW01', name: 'Ravi Kirana', upiId: 'ravi@upi' }); // from the snapshot
    expect(res.notes.join(' ')).toMatch(/changed since the move \(name, upiId\) — it was left alone/);
  });

  it('SF1 scenario B: another campaign filled an empty field of the moved payee (cross-campaign KEPT_EXISTING) ⇒ treated as changed: snapshot re-created, live kept', async () => {
    const filled = { ...PAYEE, id: 'p-y', outletCode: 'ab12', outletCodeKey: 'AB12', bankAccountNumber: '123456789012', createdAt: new Date() };
    const t = tx({ rows: live, payees: [filled] });
    const res = await undo(t, carryOver('MOVED'));
    expect(res.payee).toBe('COPIED_BACK');
    expect(t.offPortalPayee.update).not.toHaveBeenCalled();
    expect(t.offPortalPayee.createMany.mock.calls[0][0].data[0]).toMatchObject({ bankAccountNumber: null, upiId: 'ravi@upi' });
    expect(res.notes.join(' ')).toMatch(/changed since the move \(bankAccountNumber\)/);
  });

  it('closed-year later rows keep the PAN the wrong ID gave — listed loudly; NIT2: voided rows do not count as "left under the ID"', async () => {
    const t = tx({ rows: [...live, ROW('r-lastyear', { outletCode: 'AB12', outletCodeKey: 'AB12', paymentDate: lastFyDay, panNumber: 'P', onPortalAtUpload: true })] });
    t.scratchCard.findMany = jest.fn(async () => [{ offPortalPaymentId: 'r-lastyear' }]);
    const res = await undo(t, carryOver('NONE'));
    expect(res.closedYearRowsKeptPan).toEqual(['r-lastyear']);
    expect(dataOf(t, 'r-lastyear')).toEqual({ outletCode: 'NOID-clnew01', outletCodeKey: 'NOID-CLNEW01', flags: ['SCRATCH_PRIZE', 'TDS_METHOD_PENDING', 'NEW_PAYEE', 'NO_PAN'] });
    expect(res.notes.join(' ')).toMatch(/1 last-year row\(s\) keep the PAN the wrong ID gave them .* correct a filed return manually if needed/);
    expect(t.auditLog.create.mock.calls[0][0].data.newValues.closedYearRowsKeptPan).toEqual(['r-lastyear']);
    expect(t.offPortalPayment.count.mock.calls[0][0].where).toMatchObject({ outletCodeKey: 'AB12', voidedAt: null });
  });
});
