/**
 * WP-B5b — the scratch 194R recorder × REAL Postgres (SCRATCH-CARD-MODULE-DESIGN.md §6A, §11 OQ-18 / OQ-20).
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_ADMIN_URL=postgresql://…@localhost:<port>/postgres npx jest --config ./test/jest-e2e.json scratch-tds --maxWorkers=1
 *
 * Proves: a PAID import writes exactly ONE register row per card (method NULL, KYC'd outlet ⇒ portal spelling + owner
 * PAN, list-only outlet ⇒ off-portal payee + no PAN), the upload row + card link + RECORDED event; the same file again
 * and two concurrent imports never double-record; a register write failure (ambiguous code / a throw after the rows)
 * rolls back its WHOLE part (import in parts, owner 2026-12-02); multi-part: ONE register upload per file, exactly one
 * row per PAID card across parts and a re-upload after a failed part; FAILED → PAID correction writes its row;
 * VOIDED_OUTSIDE event written by a confirm (once per row), never by a read; a bank return voids (reason "Scratch bank return: …") and a re-pay writes a fresh row; a row
 * already voided in the register (M8) never blocks and is reported; "194R row voided outside scratch: N"; tenant
 * isolation; and the 194R report then counts the prize with the "TDS method not yet recorded" note.
 */
import { randomBytes } from 'node:crypto';
import * as XLSX from 'xlsx';
import { UnprocessableEntityException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchPayoutsService } from '../src/scratch/payouts/scratch-payouts.service';
import type { ScratchPaidCard, ScratchPayoutHookContext } from '../src/scratch/payouts/scratch-payout-hook';
import { ScratchOffPortalRecorder } from '../src/scratch/tds/off-portal-recorder.service';
import { scratchTdsStatusFor } from '../src/scratch/tds/scratch-tds-status';
import { voidOffPortalPaymentTx } from '../src/off-portal-payments/off-portal-payments.service';
import { TdsService } from '../src/tds/tds.service';
import { DEFAULT_RESOLVED_TDS_STATUTORY, financialYear } from '../src/tds/tds.helpers';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, serverOnly, startDisposableDb } from './support/disposable-postgres';
import { scratchApplyHarness } from './support/scratch-payout-background';

jest.setTimeout(300_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const itServer = serverOnly(MODE, 'a true race / storm needs parallel sessions — PGlite runs one serialised session, so it would prove nothing');
/**
 * The payout import (ScratchPayoutsService.importConfirm → runBackgroundApply) holds an advisory lock in a transaction
 * on ONE connection while it runs further queries / transactions on OTHER connections. PGlite has a single connection,
 * so the inner work waits for the outer transaction until its 60 s timeout ("A commit cannot be executed on an expired
 * transaction") — a limit of the harness, not of the product. Every case that goes through the import runs on a real
 * server only (the pre-release CI run), with the reason printed here on PGlite.
 */
const itTwoConnections = serverOnly(MODE, 'the payout import holds its lock transaction on one connection while its work runs on others');
const rid = () => randomBytes(4).toString('hex');

/** The real recorder, but it can be told to fail AFTER writing the register rows (simulated register write failure). */
class FailableRecorder extends ScratchOffPortalRecorder {
  failAfterRecord = false;
  /** Fail AFTER writing the register rows, only in this part. */
  failOnPart: number | null = null;
  async onPaid(ctx: ScratchPayoutHookContext, cards: ScratchPaidCard[]) {
    const r = await super.onPaid(ctx, cards);
    if (this.failAfterRecord || this.failOnPart === ctx.part.index) throw new UnprocessableEntityException('simulated register write failure');
    return r;
  }
}

const yesterday = () => new Date(Date.now() - 86_400_000);
const paidOn = () => {
  const x = yesterday();
  return `${String(x.getUTCDate()).padStart(2, '0')}/${String(x.getUTCMonth() + 1).padStart(2, '0')}/${x.getUTCFullYear()}`;
};

d(`Scratch 194R recorder × real Postgres (B5b) [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: ScratchPayoutsService;
  let hook: FailableRecorder;
  let confirmAndRun: ReturnType<typeof scratchApplyHarness>['confirmAndRun'];

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 20 });
    prisma = db.prisma({ poolSize: 20 });
    const storage = {
      generateKey: (folder: string, name: string) => `${folder}/${rid()}-${name}`,
      uploadFile: jest.fn(async (_b: Buffer, key: string) => key),
      deleteFile: jest.fn(async () => undefined),
    };
    hook = new FailableRecorder();
    void storage;
    const bg = scratchApplyHarness(prisma, hook);
    svc = bg.svc;
    confirmAndRun = bg.confirmAndRun;
    console.log(`[B5b] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  async function tenant() {
    const t = `t${rid()}`;
    await prisma.client.create({
      data: { id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(), branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {} },
    });
    const lvl = await prisma.salesHierarchyLevel.create({ data: { clientId: t, code: 'XSR', name: 'XSR', level: 1 } });
    const repUserId = `u_rep_${rid()}`;
    await prisma.user.create({ data: { id: repUserId, clientId: t, phone: `9${rid()}`, name: 'Rep', role: 'SALES_ISR', status: 'ACTIVE' } });
    const rep = await prisma.salesUser.create({ data: { clientId: t, userId: repUserId, hierarchyLevelId: lvl.id, employeeCode: 'E-1' } });
    const gifsyId = `u_g_${rid()}`;
    await prisma.user.create({ data: { id: gifsyId, clientId: t, phone: `7${rid()}`, name: 'Gifsy Ops', role: 'GIFSY_ADMIN', status: 'ACTIVE' } });
    const gifsy: JwtPayload = { sub: gifsyId, role: 'GIFSY_ADMIN', clientId: t, phone: '', name: 'G', assumed: true } as JwtPayload;
    const hoId = `u_ho_${rid()}`;
    await prisma.user.create({ data: { id: hoId, clientId: t, phone: `8${rid()}`, name: 'Asha HO', role: 'CLIENT_ADMIN', status: 'ACTIVE' } });
    const campaign = await prisma.scratchCampaign.create({
      data: {
        clientId: t, code: `C${rid().slice(0, 4).toUpperCase()}`, name: 'Diwali', cardPrefix: 'PL', createdById: gifsyId, redemptionOn: false,
        startsAt: new Date(Date.now() - 10 * 86_400_000), endsAt: new Date(Date.now() - 86_400_000), settings: {},
      },
    });
    const club = await prisma.scratchClub.create({ data: { clientId: t, campaignId: campaign.id, name: 'Gold', sortOrder: 1, minCases: 1, capPerOutlet: 6, hasCards: true } });
    const batch = await prisma.scratchStockBatch.create({ data: { clientId: t, campaignId: campaign.id, source: 'FORM', lines: [], cardCount: 0, totalPaise: 0n, createdById: gifsyId } });
    const type = await prisma.outletType.create({ data: { code: `T_${rid()}`, name: 'T' } });
    let n = 0;
    let seq = 0;
    /** A portal outlet (KYC'd owner with this PAN, or no PAN) of THIS tenant. */
    const portalOutlet = async (code: string, pan: string | null) => {
      const partner = await prisma.channelPartner.create({ data: { clientId: t, partnerCode: `P-${rid()}`, businessName: 'Portal Shop', ownerName: 'Owner', panNumber: pan } });
      await prisma.outlet.create({ data: { clientId: t, partnerId: partner.id, outletTypeId: type.id, outletCode: code, name: 'Portal Shop', city: 'X', state: 'Y' } });
      return partner;
    };
    const redeem = async (amounts: bigint[], o: { code?: string; name?: string | null } = {}) => {
      const code = o.code ?? `O${rid()}`;
      const upi = `shop${rid()}@upi`;
      const outlet = await prisma.scratchOutlet.create({
        data: {
          clientId: t, campaignId: campaign.id, outletCode: code, outletCodeKey: code.trim().toUpperCase(), inList: true, nameSource: 'NONE', name: o.name ?? null,
          upiId: upi, upiKey: upi.toLowerCase(), upiCaptureMethod: 'MANUAL', upiCapturedAt: new Date(),
        },
      });
      const r = await prisma.scratchRedemption.create({
        data: {
          clientId: t, campaignId: campaign.id, outletId: outlet.id, clubId: club.id, ref: `SC-${campaign.code}-${String(++seq).padStart(6, '0')}`,
          redeemedByUserId: repUserId, redeemedBySalesUserId: rep.id, zoneKey: 'UNZONED', outletMobile: `98765${String(seq).padStart(5, '0')}`,
          casesBefore: 0, casesAfter: 10, cardCount: amounts.length, totalAmountPaise: amounts.reduce((s, a) => s + a, 0n),
          otpCodeId: `otp-${rid()}`, idempotencyKey: `k-${rid()}`, linkTokenHash: `h-${rid()}`, linkIssuedAt: new Date(), upiIdSnapshot: upi,
        },
      });
      const cards: Awaited<ReturnType<typeof prisma.scratchCard.create>>[] = [];
      for (const [i, amountPaise] of amounts.entries()) {
        cards.push(
          await prisma.scratchCard.create({
            data: {
              clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id, cardNumber: `PL-${t.slice(1, 5).toUpperCase()}${String(n++).padStart(4, '0')}`,
              status: 'ISSUED', redemptionId: r.id, slot: i + 1, amountPaise, zoneKey: 'UNZONED', drawnAt: new Date(Date.now() + n),
              approvalStatus: 'APPROVED', approvedAt: new Date(), approvedById: gifsyId,
            },
          }),
        );
      }
      return { redemption: r, cards, outlet };
    };
    return { t, gifsy, gifsyId, hoId, campaign, redeem, portalOutlet };
  }

  const rowsOf = (buf: Buffer) => {
    const wb = XLSX.read(buf, { type: 'buffer' });
    return XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  };
  const resultFile = (rows: Record<string, unknown>[], name = `result-${rid()}.xlsx`): Express.Multer.File => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Payments');
    return { buffer: Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })), originalname: name } as Express.Multer.File;
  };
  const fill = (rows: Record<string, unknown>[], f: (r: Record<string, unknown>) => Record<string, unknown>) => rows.map((r) => ({ ...r, ...f(r) }));
  const download = async (u: JwtPayload, exportId: string) => rowsOf((await svc.exportXlsx(u, exportId)).buffer);
  const apply = async (u: JwtPayload, campaignId: string, file: Express.Multer.File) => {
    const p = await svc.importPreview(u, campaignId, file);
    return { preview: p, result: await confirmAndRun(u, campaignId, file, p.fileSha256) };
  };
  const payAll = async (w: Awaited<ReturnType<typeof tenant>>, utr = () => `U${rid()}`) => {
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    return { e, rows, ...(await apply(w.gifsy, w.campaign.id, resultFile(fill(rows, () => ({ Status: 'PAID', UTR: utr(), 'Paid on': paidOn() }))))) };
  };
  const istDay = (x: Date) => x.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  /** Q4 (owner 2026-12-03): a UTR is ≥ 6 letters / digits only — derive one from a card number. */
  const alnum = (x: unknown) => String(x).replace(/[^A-Za-z0-9]/g, '').toUpperCase();

  itTwoConnections("PAID import ⇒ exactly one register row per card (method NULL); KYC'd outlet ⇒ portal spelling + owner PAN; list-only ⇒ payee + no PAN; same file again ⇒ nothing more", async () => {
    const w = await tenant();
    await w.portalOutlet('KYC1', 'abcde1234f');
    const kyc = await w.redeem([5_000n, 7_000n], { code: 'kyc1', name: 'Kyc Shop' });
    const listOnly = await w.redeem([3_000n], { code: `L${rid()}`, name: null });
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    const file = resultFile(fill(rows, (r) => ({ Status: 'PAID', UTR: `UTR${alnum(r['Card number'])}`, 'Paid on': paidOn() })), 'bank-result.xlsx');
    const { preview, result } = await apply(w.gifsy, w.campaign.id, file);

    expect(preview.tdsNotes[0]).toBe(
      '194R: 3 prizes (₹150.00) will be recorded in Off-portal payments with TDS method not yet recorded; 0 register rows will be voided; 0 already voided.',
    );
    expect(preview.tdsNotes).toContain("194R payee: 2 prizes under the outlet owner's portal PAN; 1 prize with no PAN (no-PAN rate); 1 prize to outlets not on the portal (added as off-portal payees).");
    expect(result.tdsNotes).toEqual(['194R: 3 prizes (₹150.00) recorded in Off-portal payments with TDS method not yet recorded.']);
    expect(result.message).toMatch(/recorded in Off-portal payments/);

    const imp = await prisma.scratchPayoutImport.findUniqueOrThrow({ where: { id: result.importId } });
    expect(imp.offPortalUploadId).toBeTruthy();
    const up = await prisma.offPortalPaymentUpload.findUniqueOrThrow({ where: { id: imp.offPortalUploadId! } });
    expect(up).toMatchObject({
      clientId: w.t, fileName: `scratch:${w.campaign.code}:bank-result.xlsx`, fileKey: imp.fileKey, fileSha256: imp.fileSha256,
      rowsInFile: 3, recordedCount: 3, skippedCount: 0, totalPaise: 15_000n, acknowledged: { SCRATCH_PRIZE: 3, TDS_METHOD_PENDING: 3 }, uploadedById: w.gifsyId,
    });
    const pays = await prisma.offPortalPayment.findMany({ where: { clientId: w.t }, orderBy: { rowNumber: 'asc' } });
    expect(pays).toHaveLength(3);
    const day = istDay(yesterday());
    for (const p of pays) {
      expect(p).toMatchObject({
        uploadId: up.id, tdsSection: 'SEC_194R', tdsMethodology: null, payoutStream: 'INCENTIVE', paymentMode: 'CASH', filePan: null,
        bankAccountNumber: null, ifsc: null, supersedesOffPlatformEntryId: null, createdById: w.gifsyId, voidedAt: null, period: day.slice(0, 7),
      });
      expect(istDay(p.paymentDate)).toBe(day);
      expect(p.paymentDate.toISOString()).toMatch(/T18:30:00\.000Z$/); // 00:00 IST
    }
    const byCard = new Map(pays.map((p) => [p.narration!.split(' ')[1], p]));
    const k0 = byCard.get(kyc.cards[0].cardNumber)!;
    expect(k0).toMatchObject({
      outletCode: 'KYC1', outletCodeKey: 'KYC1', outletName: 'Kyc Shop', onPortalAtUpload: true, portalPan: 'ABCDE1234F', panNumber: 'ABCDE1234F',
      amountPaise: 5_000n, utr: `UTR${alnum(kyc.cards[0].cardNumber)}`, phone: kyc.redemption.outletMobile, upiId: kyc.outlet.upiId,
      flags: ['SCRATCH_PRIZE', 'TDS_METHOD_PENDING', 'PORTAL_PAN_USED'],
      narration: `SCRATCH ${kyc.cards[0].cardNumber} · ${kyc.redemption.ref} · ${e.export.code} · UTR UTR${alnum(kyc.cards[0].cardNumber)}`,
    });
    const l0 = byCard.get(listOnly.cards[0].cardNumber)!;
    expect(l0).toMatchObject({
      outletCode: listOnly.outlet.outletCode, outletName: listOnly.outlet.outletCode, onPortalAtUpload: false, portalPan: null, panNumber: null,
      flags: ['SCRATCH_PRIZE', 'TDS_METHOD_PENDING', 'NEW_PAYEE', 'NO_PAN'],
    });
    const payee = await prisma.offPortalPayee.findMany({ where: { clientId: w.t } });
    expect(payee).toEqual([expect.objectContaining({ outletCodeKey: listOnly.outlet.outletCodeKey, name: listOnly.outlet.outletCode, phone: listOnly.redemption.outletMobile, upiId: listOnly.outlet.upiId, panNumber: null })]);
    // Cards linked + RECORDED events.
    for (const c of [...kyc.cards, ...listOnly.cards]) {
      const card = await prisma.scratchCard.findUniqueOrThrow({ where: { id: c.id } });
      expect(card.offPortalPaymentId).toBe(byCard.get(c.cardNumber)!.id);
      expect(card.tdsRecordedAt).toBeInstanceOf(Date);
      expect(await prisma.scratchTdsEvent.findMany({ where: { cardId: c.id } })).toEqual([expect.objectContaining({ kind: 'RECORDED', offPortalPaymentId: card.offPortalPaymentId, importId: result.importId })]);
    }
    // Same file again ⇒ every row already done, no second row.
    const again = await confirmAndRun(w.gifsy, w.campaign.id, file, preview.fileSha256);
    expect(again).toMatchObject({ alreadyImported: true, paid: 0, alreadyDone: 3, tdsNotes: [] });
    // A different file with the same PAID rows ⇒ ALREADY_DONE, no second row.
    const second = await apply(w.gifsy, w.campaign.id, resultFile(fill(rows, (r) => ({ Status: 'PAID', UTR: `UTR${alnum(r['Card number'])}`, 'Paid on': paidOn(), Note: 'x' }))));
    expect(second.result.paid).toBe(0);
    expect(await prisma.offPortalPayment.count({ where: { clientId: w.t } })).toBe(3);
    expect(await prisma.offPortalPaymentUpload.count({ where: { clientId: w.t } })).toBe(1);
    // Payments overview: every card recorded, nothing voided outside.
    const ov = await svc.overview(w.gifsy, w.campaign.id);
    expect(ov.tds194R.counts.RECORDED).toEqual({ cards: 3, amountPaise: 15_000 });
    expect(ov.tds194R.voidedOutsideNote).toBeNull();
  });

  itServer('two concurrent imports paying the same cards (different files) never double-record', async () => {
    const w = await tenant();
    await w.redeem([2_000n, 3_000n, 4_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    const files = [1, 2, 3].map((i) => resultFile(fill(rows, (r) => ({ Status: 'PAID', UTR: `CC${i}${alnum(r['Card number'])}`, 'Paid on': paidOn() }))));
    const previews = await Promise.all(files.map((f) => svc.importPreview(w.gifsy, w.campaign.id, f)));
    const res = await Promise.allSettled(files.map((f, i) => confirmAndRun(w.gifsy, w.campaign.id, f, previews[i].fileSha256)));
    const ok = res.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof confirmAndRun>>> => r.status === 'fulfilled');
    expect(ok.reduce((s, r) => s + r.value.paid, 0)).toBe(3);
    const pays = await prisma.offPortalPayment.findMany({ where: { clientId: w.t } });
    expect(pays).toHaveLength(3);
    expect(new Set(pays.map((p) => p.narration!.split(' ')[1])).size).toBe(3);
    expect(await prisma.offPortalPaymentUpload.count({ where: { clientId: w.t } })).toBe(1);
    expect(await prisma.scratchTdsEvent.count({ where: { clientId: w.t, kind: 'RECORDED' } })).toBe(3);
  });

  itTwoConnections('a register write failure rolls back its WHOLE part, with an error report naming the problem card (Q6: ambiguous outlet code; a failure after the rows were written)', async () => {
    const w = await tenant();
    await w.portalOutlet('amb1', null);
    await w.portalOutlet('AMB1', 'ABCDE1234F');
    const amb = await w.redeem([5_000n], { code: 'Amb1' });
    const fine = await w.redeem([2_000n]); // same part, nothing wrong with it
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const file = resultFile(fill(await download(w.gifsy, e.export.id), (r) => ({ Status: 'PAID', UTR: `A${alnum(r['Card number'])}`, 'Paid on': paidOn() })));
    const p = await svc.importPreview(w.gifsy, w.campaign.id, file);
    expect(p.tdsNotes.join(' ')).toMatch(/Applying will be REFUSED .*Outlet ID "Amb1" matches 2 portal outlets that differ only in upper \/ lower case — fix the outlet codes first/);
    const r = await confirmAndRun(w.gifsy, w.campaign.id, file, p.fileSha256);
    expect(r).toMatchObject({ paid: 0, partsFailed: 1, notApplied: 2 });
    const rows = r.skipped as { cardNumber: string; rowNumber: number; code?: string; part?: number; problemCard?: boolean; reason: string }[];
    const ambRow = rows.find((x) => x.cardNumber === amb.cards[0].cardNumber)!;
    expect(ambRow).toMatchObject({ code: 'PART_FAILED', part: 1, problemCard: true, reason: expect.stringMatching(/THIS card stopped part 1 of 1: 194R: Outlet ID "Amb1" matches 2 portal outlets .*upload the same file again/) });
    expect(rows.find((x) => x.cardNumber === fine.cards[0].cardNumber)).toMatchObject({
      code: 'PART_FAILED', part: 1, problemCard: false, reason: expect.stringMatching(new RegExp(`because of ${amb.cards[0].cardNumber} \\(row ${ambRow.rowNumber}\\): 194R: Outlet ID "Amb1" matches 2 portal outlets.*This row itself is fine`)),
    });
    expect(r.parts[0]).toMatchObject({ part: 1, ok: false, rowNumbers: rows.map((x) => x.rowNumber).sort((a, b) => a - b) });
    expect(r.parts[0].problems).toEqual([{ rowNumber: ambRow.rowNumber, cardNumber: amb.cards[0].cardNumber, reason: expect.stringMatching(/^194R: Outlet ID "Amb1" matches 2 portal outlets/) }]);
    expect(await prisma.scratchCard.findUniqueOrThrow({ where: { id: fine.cards[0].id } })).toMatchObject({ payoutStatus: 'EXPORTED' });
    const card = await prisma.scratchCard.findUniqueOrThrow({ where: { id: amb.cards[0].id } });
    expect(card).toMatchObject({ payoutStatus: 'EXPORTED', offPortalPaymentId: null, utr: null });
    expect(await prisma.scratchPayoutImport.findFirstOrThrow({ where: { campaignId: w.campaign.id } })).toMatchObject({ applied: 0, offPortalUploadId: null });
    expect(await prisma.offPortalPayment.count({ where: { clientId: w.t } })).toBe(0);

    // Rows written, then the hook fails ⇒ register rows, card PAID, events, import — all rolled back.
    const w2 = await tenant();
    const x = await w2.redeem([4_000n]);
    const e2 = await svc.createExport(w2.gifsy, w2.campaign.id, {});
    const f2 = resultFile(fill(await download(w2.gifsy, e2.export.id), () => ({ Status: 'PAID', UTR: 'BBB00001', 'Paid on': paidOn() })));
    const p2 = await svc.importPreview(w2.gifsy, w2.campaign.id, f2);
    hook.failAfterRecord = true;
    try {
      const bad = await confirmAndRun(w2.gifsy, w2.campaign.id, f2, p2.fileSha256);
      expect(bad).toMatchObject({ paid: 0, partsFailed: 1 });
      expect(bad.parts[0].error).toMatch(/simulated register write failure/);
    } finally {
      hook.failAfterRecord = false;
    }
    expect(await prisma.scratchCard.findUniqueOrThrow({ where: { id: x.cards[0].id } })).toMatchObject({ payoutStatus: 'EXPORTED', offPortalPaymentId: null, tdsRecordedAt: null });
    expect(await prisma.offPortalPayment.count({ where: { clientId: w2.t } })).toBe(0);
    expect(await prisma.offPortalPaymentUpload.count({ where: { clientId: w2.t } })).toBe(0);
    expect(await prisma.scratchTdsEvent.count({ where: { clientId: w2.t } })).toBe(0);
    expect(await prisma.scratchPayoutImport.findFirstOrThrow({ where: { campaignId: w2.campaign.id } })).toMatchObject({ applied: 0, offPortalUploadId: null });
    // And the same file applies cleanly afterwards.
    const ok = await confirmAndRun(w2.gifsy, w2.campaign.id, f2, p2.fileSha256);
    expect(ok).toMatchObject({ paid: 1, alreadyImported: true, partsFailed: 0 });
    expect(await prisma.offPortalPayment.count({ where: { clientId: w2.t } })).toBe(1);
  });

  itTwoConnections('import in parts: ONE register upload per file, exactly one row per PAID card even when part 2 fails after writing its rows and the file is uploaded again', async () => {
    const w = await tenant();
    const reds = [await w.redeem([1_000n, 2_000n]), await w.redeem([3_000n, 4_000n]), await w.redeem([5_000n, 6_000n])];
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const file = resultFile(fill(await download(w.gifsy, e.export.id), (r) => ({ Status: 'PAID', UTR: `T${alnum(r['Card number'])}`, 'Paid on': paidOn() })), 'parts.xlsx');
    svc.importPartSize = 2;
    hook.failOnPart = 2;
    try {
      const p = await svc.importPreview(w.gifsy, w.campaign.id, file);
      const r1 = await confirmAndRun(w.gifsy, w.campaign.id, file, p.fileSha256);
      expect(r1).toMatchObject({ paid: 4, partsFailed: 1 });
      expect(r1.tdsNotes[0]).toBe('194R: 4 prizes (₹140.00) recorded in Off-portal payments with TDS method not yet recorded.');
      const imp1 = await prisma.scratchPayoutImport.findUniqueOrThrow({ where: { id: r1.importId } });
      const ups = await prisma.offPortalPaymentUpload.findMany({ where: { clientId: w.t } });
      expect(ups).toHaveLength(1);
      expect(imp1.offPortalUploadId).toBe(ups[0].id);
      expect(ups[0]).toMatchObject({ recordedCount: 4, totalPaise: 14_000n, rowsInFile: 6, skippedCount: 0 /* rows not yet applied / not PAID are never register "errors" */, acknowledged: { SCRATCH_PRIZE: 4, TDS_METHOD_PENDING: 4 } });
      expect(await prisma.offPortalPayment.count({ where: { clientId: w.t } })).toBe(4);
      // No PAID card without its register row; no row for a card that is not PAID.
      for (const c of await prisma.scratchCard.findMany({ where: { campaignId: w.campaign.id } })) {
        expect(c.payoutStatus === 'PAID').toBe(c.offPortalPaymentId != null);
      }

      hook.failOnPart = null;
      const r2 = await confirmAndRun(w.gifsy, w.campaign.id, file, p.fileSha256);
      expect(r2).toMatchObject({ paid: 2, alreadyDone: 4, partsFailed: 0, alreadyImported: true });
      expect(r2.tdsNotes[0]).toBe('194R: 2 prizes (₹70.00) recorded in Off-portal payments with TDS method not yet recorded.');
      const ups2 = await prisma.offPortalPaymentUpload.findMany({ where: { clientId: w.t } });
      expect(ups2).toHaveLength(1);
      expect(ups2[0]).toMatchObject({ id: ups[0].id, recordedCount: 6, totalPaise: 21_000n, skippedCount: 0, acknowledged: { SCRATCH_PRIZE: 6, TDS_METHOD_PENDING: 6 } });
      const pays = await prisma.offPortalPayment.findMany({ where: { clientId: w.t } });
      expect(pays).toHaveLength(6);
      expect(new Set(pays.map((x) => x.narration!.split(' ')[1])).size).toBe(6);
      expect(pays.every((x) => x.uploadId === ups[0].id && x.voidedAt === null)).toBe(true);
      for (const x of reds) {
        for (const c of x.cards) {
          const card = await prisma.scratchCard.findUniqueOrThrow({ where: { id: c.id } });
          expect(card.payoutStatus).toBe('PAID');
          expect(pays.find((y) => y.id === card.offPortalPaymentId)?.narration).toContain(c.cardNumber);
        }
      }
      expect(await prisma.scratchTdsEvent.count({ where: { clientId: w.t, kind: 'RECORDED' } })).toBe(6);
      // One register audit row per part that recorded (parts 1 + 3, then the re-upload's single part).
      expect(await prisma.auditLog.count({ where: { entityType: 'OFF_PORTAL_PAYMENT_UPLOAD', entityId: ups[0].id } })).toBe(3);
    } finally {
      svc.importPartSize = 500;
      hook.failOnPart = null;
    }
  });

  itTwoConnections('FAILED → PAID correction writes the 194R row (event note carries the reason); a bank-returned card corrected gets a FRESH row', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows, () => ({ Status: 'FAILED', 'Failure reason': 'timeout' }))));
    expect(await prisma.offPortalPayment.count({ where: { clientId: w.t } })).toBe(0);
    const { preview, result } = await apply(w.gifsy, w.campaign.id, resultFile(fill(rows, () => ({ Status: 'PAID', UTR: 'COR0000001', 'Paid on': paidOn(), 'Failure reason': 'bank statement shows it paid' }))));
    expect(preview.tdsNotes[0]).toMatch(/^194R: 1 prize \(₹50\.00\) will be recorded/);
    expect(result).toMatchObject({ paid: 1, corrected: 1 });
    const c = await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } });
    expect(c.payoutStatus).toBe('PAID');
    const reg = await prisma.offPortalPayment.findUniqueOrThrow({ where: { id: c.offPortalPaymentId! } });
    expect(reg).toMatchObject({ utr: 'COR0000001', amountPaise: 5_000n, voidedAt: null, narration: `SCRATCH ${a.cards[0].cardNumber} · ${a.redemption.ref} · ${e.export.code} · UTR COR0000001` });
    const ev = await prisma.scratchTdsEvent.findFirstOrThrow({ where: { cardId: c.id, kind: 'RECORDED' } });
    expect(ev.note).toMatch(/correction FAILED → PAID: bank statement shows it paid/);
  });

  itTwoConnections('bank return voids the row (register void, reason, audit); re-export → re-pay writes a FRESH row', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    const { rows } = await payAll(w, () => 'UTR000001');
    const first = await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } });
    const rowId = first.offPortalPaymentId!;
    // A plain FAILED on the paid card is refused (Q3) — nothing voided.
    const stale = await apply(w.gifsy, w.campaign.id, resultFile(fill(rows, () => ({ Status: 'FAILED', UTR: '', 'Failure reason': 'account closed' }))));
    expect(stale.result).toMatchObject({ returned: 0, refused: 1 });
    expect((await prisma.offPortalPayment.findUniqueOrThrow({ where: { id: rowId } })).voidedAt).toBeNull();
    const ret = resultFile(fill(rows, () => ({ Status: 'RETURNED', UTR: '', 'Failure reason': 'account closed' })));
    const { preview, result } = await apply(w.gifsy, w.campaign.id, ret);
    expect(preview.tdsNotes[0]).toMatch(/0 prizes .* 1 register row will be voided; 0 already voided\./);
    expect(result.tdsNotes).toEqual(['194R: 1 register row voided for the bank returns.']);
    const reg = await prisma.offPortalPayment.findUniqueOrThrow({ where: { id: rowId } });
    expect(reg.voidReason).toBe(`Scratch bank return: ${a.cards[0].cardNumber} · account closed`);
    expect(reg.voidedById).toBe(w.gifsyId);
    expect(await prisma.auditLog.count({ where: { entityType: 'OFF_PORTAL_PAYMENT', entityId: rowId } })).toBe(1);
    const c = await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } });
    expect(c).toMatchObject({ payoutStatus: 'FAILED', offPortalPaymentId: null });
    expect(c.tdsVoidedAt?.toISOString()).toBe(reg.voidedAt!.toISOString());
    expect((await scratchTdsStatusFor(prisma, w.t, [c.id])).get(c.id)?.status).toBe('VOIDED');

    // Re-export + re-pay ⇒ a fresh live row; history RECORDED → VOIDED → RECORDED.
    await payAll(w, () => 'UTR000002');
    const live = await prisma.offPortalPayment.findMany({ where: { clientId: w.t, voidedAt: null } });
    expect(live).toHaveLength(1);
    expect(live[0].id).not.toBe(rowId);
    expect(live[0].utr).toBe('UTR000002');
    const c2 = await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } });
    expect(c2.offPortalPaymentId).toBe(live[0].id);
    const ev = await prisma.scratchTdsEvent.findMany({ where: { cardId: c.id }, orderBy: { createdAt: 'asc' } });
    expect(ev.map((x) => x.kind)).toEqual(['RECORDED', 'VOIDED', 'RECORDED']);
    expect(ev[1].offPortalPaymentId).toBe(rowId);
  });

  itTwoConnections('M8: a row voided in the register while the card is PAID ⇒ "voided outside scratch: 1"; then a bank return never blocks and says "already voided"', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    const b = await w.redeem([6_000n]);
    const { rows } = await payAll(w);
    const ca = await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } });
    // An admin voids A's row from Off-portal payments (the register's own void).
    await prisma.$transaction((tx) => voidOffPortalPaymentTx(tx, { clientId: w.t, id: ca.offPortalPaymentId!, actorId: w.hoId, reason: 'entered twice' }));
    const ov = await svc.overview(w.gifsy, w.campaign.id);
    expect(ov.tds194R.voidedOutsideNote).toBe('194R row voided outside scratch: 1');
    expect(ov.tds194R.counts.VOIDED_OUTSIDE.cards).toBe(1);
    expect(ov.tds194R.cards[0]).toMatchObject({ cardNumber: a.cards[0].cardNumber, status: 'VOIDED_OUTSIDE', registerVoidReason: 'entered twice' });
    expect((await scratchTdsStatusFor(prisma, w.t, [ca.id, b.cards[0].id])).get(b.cards[0].id)?.status).toBe('RECORDED');

    // A confirm that meets A (still PAID, row voided outside) writes ONE VOIDED_OUTSIDE event; a preview / read never does.
    const paidAgain = resultFile(fill(rows, (r) => ({ Status: 'PAID', UTR: r['Card number'] === a.cards[0].cardNumber ? ca.utr : 'OTHER00001', 'Paid on': paidOn() })));
    const pv = await svc.importPreview(w.gifsy, w.campaign.id, paidAgain);
    expect(await prisma.scratchTdsEvent.count({ where: { cardId: ca.id, kind: 'VOIDED_OUTSIDE' } })).toBe(0);
    const vo = await confirmAndRun(w.gifsy, w.campaign.id, paidAgain, pv.fileSha256);
    expect(vo).toMatchObject({ paid: 0, voidedOutsideFlagged: 1 });
    expect(vo.tdsNotes).toContain('194R row voided outside scratch: 1 — flagged now for a manual fix (these cards are still PAID; see the 194R list on this page).');
    const outside = await prisma.scratchTdsEvent.findMany({ where: { cardId: ca.id, kind: 'VOIDED_OUTSIDE' } });
    expect(outside).toEqual([expect.objectContaining({ offPortalPaymentId: ca.offPortalPaymentId, importId: vo.importId, note: expect.stringMatching(/voided in Off-portal payments outside scratch .*entered twice/) })]);
    await confirmAndRun(w.gifsy, w.campaign.id, paidAgain, pv.fileSha256); // again ⇒ no second event
    expect(await prisma.scratchTdsEvent.count({ where: { cardId: ca.id, kind: 'VOIDED_OUTSIDE' } })).toBe(1);

    // Both cards come back from the bank: A's row is already void (M8), B's is voided now.
    const ret = resultFile(fill(rows, () => ({ Status: 'RETURNED', UTR: '', 'Failure reason': 'returned by bank' })));
    const { preview, result } = await apply(w.gifsy, w.campaign.id, ret);
    const m8 = new RegExp(`${a.cards[0].cardNumber}: 194R row already voided in the register on .+ by Asha HO \\(entered twice\\) — nothing more to void`);
    expect(preview.tdsNotes[0]).toMatch(/1 register row will be voided; 1 already voided\./);
    expect(preview.tdsNotes.some((n) => m8.test(n))).toBe(true);
    expect(result).toMatchObject({ returned: 2 });
    expect(result.tdsNotes.some((n) => m8.test(n))).toBe(true);
    const caAfter = await prisma.scratchCard.findUniqueOrThrow({ where: { id: ca.id } });
    const regA = await prisma.offPortalPayment.findUniqueOrThrow({ where: { id: ca.offPortalPaymentId! } });
    expect(caAfter).toMatchObject({ payoutStatus: 'FAILED', offPortalPaymentId: null });
    expect(caAfter.tdsVoidedAt?.toISOString()).toBe(regA.voidedAt!.toISOString());
    expect(regA.voidReason).toBe('entered twice'); // untouched
    expect(await prisma.scratchTdsEvent.findFirst({ where: { cardId: ca.id, kind: 'ALREADY_VOIDED' } })).toBeTruthy();
    const ov2 = await svc.overview(w.gifsy, w.campaign.id);
    expect(ov2.tds194R.voidedOutsideNote).toBeNull();
    expect(ov2.tds194R.counts.ALREADY_VOIDED.cards).toBe(1);
    expect(ov2.tds194R.counts.VOIDED.cards).toBe(1);
  });

  itTwoConnections("tenant isolation: rows carry the campaign's clientId; another tenant's portal outlet / PAN is never used; other tenant sees nothing", async () => {
    const a = await tenant();
    const b = await tenant();
    await b.portalOutlet('SAME1', 'ZZZZZ9999Z'); // same code, OTHER tenant
    const ax = await a.redeem([5_000n], { code: 'SAME1' });
    await payAll(a);
    const pays = await prisma.offPortalPayment.findMany({ where: { narration: { contains: a.campaign.code } } });
    expect(pays).toHaveLength(1);
    expect(pays[0]).toMatchObject({ clientId: a.t, onPortalAtUpload: false, panNumber: null });
    expect(await prisma.offPortalPayment.count({ where: { clientId: b.t } })).toBe(0);
    await b.redeem([1_000n]);
    const ovB = await svc.overview(b.gifsy, b.campaign.id);
    expect(ovB.tds194R.counts.RECORDED.cards).toBe(0);
    expect(await scratchTdsStatusFor(prisma, b.t, [ax.cards[0].id])).toEqual(new Map());
    expect((await scratchTdsStatusFor(prisma, a.t, [ax.cards[0].id])).get(ax.cards[0].id)?.status).toBe('RECORDED');
  });

  itTwoConnections('the 194R report counts the prize (cash, client-borne) with the "TDS method not yet recorded" note', async () => {
    const w = await tenant();
    await w.portalOutlet('REP1', 'PQRST6789K');
    await w.redeem([2_000_000n], { code: 'REP1' }); // ₹20,000 — above the 194R threshold
    await payAll(w);
    const tds = new TdsService(
      prisma as unknown as PrismaService,
      { getForFy: async () => DEFAULT_RESOLVED_TDS_STATUTORY } as never,
      { resolveTdsPolicy: async () => ({ section: 'SEC_194R', methodology: 'GROSS_UP' }) } as never,
    );
    const { rows, summary } = await tds.report194R(w.t, financialYear(yesterday()).fyLabel);
    const row = rows.find((r) => r.panNumber === 'PQRST6789K')!;
    expect(row).toBeDefined();
    expect(row.offPortalPaidPaise).toBe(2_000_000n);
    expect(row.offPortalMethodPendingPaise).toBe(2_000_000n);
    expect(row.note).toMatch(/of it is scratch-card prizes.*TDS method not yet recorded/);
    expect(summary).toMatchObject({ totalOffPortalMethodPendingPaise: 2_000_000n, offPortalMethodPendingRetailerCount: 1 });
  });
});
