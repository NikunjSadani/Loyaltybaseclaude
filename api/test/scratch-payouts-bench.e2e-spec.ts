/**
 * BENCHMARK (not a test of behaviour) — how long a payment-result import takes on a real Postgres, to size
 * PAYOUT_IMPORT_MAX_ROWS (since 2026-12-03 the apply runs in the BACKGROUND — Downloads worker, 60-min task — so the
 * limit is 50,000 rows; "confirm s" below = queue + the inline background run). Never runs in CI / the normal suite: skipped unless SCRATCH_PAYOUT_BENCH=1 AND a
 * disposable server Postgres is configured.
 *
 * HOW TO RUN (local throw-away DB only — the harness refuses non-localhost hosts):
 *   SCRATCH_PAYOUT_BENCH=1 WRE_PG_ADMIN_URL=postgresql://…@localhost:<port>/postgres \
 *     npx jest --config ./test/jest-e2e.json scratch-payouts-bench --maxWorkers=1
 *   Optional SCRATCH_PAYOUT_BENCH_SIZES=2000,5000 (default 2000,5000,10000,20000).
 *
 * Per size: a fresh tenant + campaign, outlets with names + UPI, redemptions of 1–3 cards, every card APPROVED and
 * exported (payment files of ≤ 10,000 cards), the downloaded rows filled PAID (UTR, paid-on date), written as ONE
 * xlsx; then PREVIEW and CONFIRM are timed with the REAL 194R recorder (one off-portal register row per paid card)
 * and CREDITED queued per redemption (template configured). Prints a table: rows, file bytes, preview s, confirm s.
 */
import { randomBytes } from 'node:crypto';
import * as XLSX from 'xlsx';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchPayoutsService } from '../src/scratch/payouts/scratch-payouts.service';
import { ScratchOffPortalRecorder } from '../src/scratch/tds/off-portal-recorder.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, startDisposableDb } from './support/disposable-postgres';
import { scratchApplyHarness } from './support/scratch-payout-background';

jest.setTimeout(60 * 60_000);

const ON = process.env.SCRATCH_PAYOUT_BENCH === '1' && disposableMode() === 'server';
const d = ON ? describe : describe.skip;
const rid = () => randomBytes(4).toString('hex');
const SIZES = (process.env.SCRATCH_PAYOUT_BENCH_SIZES ?? '2000,5000,10000,20000')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => n > 0);
const SHOPS = ['Shree Ganesh Kirana Stores', 'Maa Durga General Store', 'New Bharat Provision', 'Sai Krupa Traders', 'Jai Hind Super Market'];

d('Scratch payout import — timing benchmark (SCRATCH_PAYOUT_BENCH=1)', () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: ScratchPayoutsService;
  let confirmAndRun: ReturnType<typeof scratchApplyHarness>['confirmAndRun'];
  const results: { rows: number; fileBytes: number; previewS: number; confirmS: number; parts: number; paid: number; recorded: string; credited: number }[] = [];

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 10 });
    prisma = db.prisma({ poolSize: 10 });
    const storage = {
      generateKey: (folder: string, name: string) => `${folder}/${rid()}-${name}`,
      uploadFile: async (_b: Buffer, key: string) => key,
      deleteFile: async () => undefined,
    };
    void storage;
    const bg = scratchApplyHarness(prisma, new ScratchOffPortalRecorder());
    svc = bg.svc;
    confirmAndRun = bg.confirmAndRun;
  });
  afterAll(async () => {
    if (results.length) {
      console.log(
        '[bench] scratch payout import\n' +
          'rows\tfile bytes\tfile MiB\tpreview s\tconfirm s\tparts\tpaid\tcredited\t194R\n' +
          results
            .map((r) => [r.rows, r.fileBytes, (r.fileBytes / 1048576).toFixed(2), r.previewS.toFixed(1), r.confirmS.toFixed(1), r.parts, r.paid, r.credited, r.recorded].join('\t'))
            .join('\n'),
      );
    }
    if (db) await db.dispose();
  });

  /** A tenant + campaign with `cards` APPROVED cards (1–3 per redemption), every card exported; returns the filled rows. */
  async function seed(cards: number) {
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
    const gifsy = { sub: gifsyId, role: 'GIFSY_ADMIN', clientId: t, phone: '', name: 'G', assumed: true } as JwtPayload;
    const code = `C${rid().slice(0, 4).toUpperCase()}`;
    const campaign = await prisma.scratchCampaign.create({
      data: {
        clientId: t, code, name: 'Diwali', cardPrefix: 'PL', createdById: gifsyId, redemptionOn: false,
        startsAt: new Date(Date.now() - 10 * 86_400_000), endsAt: new Date(Date.now() - 86_400_000),
        settings: { whatsapp: { credited: { templateName: 'sc_credited', bodyVars: ['ref', 'totalAmount'] } } },
      },
    });
    const club = await prisma.scratchClub.create({ data: { clientId: t, campaignId: campaign.id, name: 'Gold', sortOrder: 1, minCases: 1, capPerOutlet: 6, hasCards: true } });
    const batch = await prisma.scratchStockBatch.create({ data: { clientId: t, campaignId: campaign.id, source: 'FORM', lines: [], cardCount: 0, totalPaise: 0n, createdById: gifsyId } });

    // Redemptions of 1, 2, 3, 1, 2, 3 … cards — one outlet each.
    const sizes: number[] = [];
    for (let left = cards, k = 0; left > 0; k++) {
      const s = Math.min(left, (k % 3) + 1);
      sizes.push(s);
      left -= s;
    }
    const now = Date.now();
    const outlets = sizes.map((_, i) => {
      const oc = `OUT${String(i).padStart(7, '0')}`;
      const upi = `98${String(10_000_000 + i).padStart(8, '0')}@okhdfcbank`;
      return {
        id: `so_${t}_${i}`, clientId: t, campaignId: campaign.id, outletCode: oc, outletCodeKey: oc, inList: true, nameSource: 'NONE' as const,
        name: `${SHOPS[i % SHOPS.length]} ${i}`, upiId: upi, upiKey: upi, upiCaptureMethod: 'MANUAL' as const, upiCapturedAt: new Date(),
      };
    });
    const reds = sizes.map((s, i) => ({
      id: `sr_${t}_${i}`, clientId: t, campaignId: campaign.id, outletId: outlets[i].id, clubId: club.id, ref: `SC-${code}-${String(i + 1).padStart(6, '0')}`,
      redeemedByUserId: repUserId, redeemedBySalesUserId: rep.id, zoneKey: 'UNZONED', outletMobile: `98${String(10_000_000 + i).padStart(8, '0')}`,
      casesBefore: 0, casesAfter: 10, cardCount: s, totalAmountPaise: BigInt(s) * 10_000n,
      otpCodeId: `otp-${t}-${i}`, idempotencyKey: `k-${t}-${i}`, linkTokenHash: `h-${t}-${i}`, linkIssuedAt: new Date(), upiIdSnapshot: outlets[i].upiId,
    }));
    let n = 0;
    const cardRows = sizes.flatMap((s, i) =>
      Array.from({ length: s }, (_, j) => ({
        clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id, cardNumber: `PL-${String(n).padStart(7, '0')}`,
        status: 'ISSUED' as const, redemptionId: reds[i].id, slot: j + 1, amountPaise: 10_000n, zoneKey: 'UNZONED', drawnAt: new Date(now + n++),
        approvalStatus: 'APPROVED' as const, approvedAt: new Date(), approvedById: gifsyId,
      })),
    );
    const chunk = <T,>(xs: T[], k = 2_000) => Array.from({ length: Math.ceil(xs.length / k) }, (_, i) => xs.slice(i * k, (i + 1) * k));
    for (const c of chunk(outlets)) await prisma.scratchOutlet.createMany({ data: c });
    for (const c of chunk(reds)) await prisma.scratchRedemption.createMany({ data: c });
    for (const c of chunk(cardRows)) await prisma.scratchCard.createMany({ data: c });

    // Export everything (≤ 10,000 cards per payment file), download, fill PAID.
    const rows: Record<string, unknown>[] = [];
    for (;;) {
      const left = await prisma.scratchCard.count({ where: { campaignId: campaign.id, payoutStatus: 'NONE' } });
      if (!left) break;
      const e = await svc.createExport(gifsy, campaign.id, { maxRows: 10_000 });
      const x = await svc.exportXlsx(gifsy, e.export.id);
      const wb = XLSX.read(x.buffer, { type: 'buffer' });
      rows.push(...XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: '' }));
    }
    const y = new Date(Date.now() - 86_400_000);
    const paidOn = `${String(y.getUTCDate()).padStart(2, '0')}/${String(y.getUTCMonth() + 1).padStart(2, '0')}/${y.getUTCFullYear()}`;
    const filled = rows.map((r, i) => ({ ...r, Status: 'PAID', UTR: `HDFCN5${String(2_412_000_000_000 + i)}`, 'Paid on': paidOn }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(filled), 'Payments');
    const buffer = Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }));
    return { gifsy, campaignId: campaign.id, file: { buffer, originalname: `bank-result-${cards}.xlsx`, size: buffer.length } as Express.Multer.File };
  }

  for (const size of SIZES) {
    it(`${size.toLocaleString('en-IN')} PAID rows: preview + confirm`, async () => {
      const s = await seed(size);
      const t0 = performance.now();
      const p = await svc.importPreview(s.gifsy, s.campaignId, s.file);
      const t1 = performance.now();
      const r = await confirmAndRun(s.gifsy, s.campaignId, s.file, p.fileSha256);
      const t2 = performance.now();
      expect(p.counts.paid).toBe(size);
      expect(r.paid).toBe(size);
      expect(r.partsFailed).toBe(0);
      results.push({
        rows: size, fileBytes: s.file.buffer.length, previewS: (t1 - t0) / 1000, confirmS: (t2 - t1) / 1000,
        parts: p.parts, paid: r.paid, credited: r.creditedQueued, recorded: r.tdsNotes[0] ?? '',
      });
      console.log(`[bench] ${size} rows: file ${s.file.buffer.length} B, preview ${((t1 - t0) / 1000).toFixed(1)} s, confirm ${((t2 - t1) / 1000).toFixed(1)} s`);
    });
  }
});
