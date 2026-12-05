/**
 * WP-B2 — payouts × REAL Postgres (SCRATCH-CARD-MODULE-DESIGN.md §5.2a, §5.2b, §6 M9 / OQ-17 / rule 4).
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_ADMIN_URL=postgresql://…@localhost:<port>/postgres npx jest --config ./test/jest-e2e.json scratch-payouts --maxWorkers=1
 * Neither WRE_PG_ADMIN_URL nor WRE_PG_EMBEDDED set → skipped. The concurrency cases need the real server mode.
 *
 * Proves: export claims only APPROVED + NONE/FAILED + UPI and lists "approved, no UPI — unpayable" loudly; re-download
 * changes nothing; two concurrent exports never claim the same card; the import is applied in PARTS (forced part size):
 * a failed part rolls back only itself and is listed, re-uploading the same file applies only the rest (per-row
 * idempotency), concurrent confirms never double-apply (409 "already running" or "already done"); FAILED → PAID
 * correction (no reason needed since 2026-12-03; refused with a newer open export); the two-unreconciled-exports refusal; a bank return needs status
 * RETURNED + a reason and calls the bank-return hook (a plain FAILED on a PAID card is refused); re-export of FAILED; RECONCILED status; the owner's
 * 2026-12-03 double-pay rules (Q2 blank export code on a multi-file card, Q4 UTR checks, Q5 dates summary, Q8 ₹0 CREDITED never sent + "paid after
 * credited" against the SENT time, Q9 no-amount cards, Q10 voided-outside check failure shown); UPI correction blocked while EXPORTED + unique clash + snapshot refresh;
 * CREDITED exactly once under concurrent imports (+ "paid after credited"); "Send now" never duplicates a SENT message;
 * tenant isolation (an assumed Gifsy admin of another brand); everything works after the campaign closed (OQ-9).
 */
import { randomBytes } from 'node:crypto';
import * as XLSX from 'xlsx';
import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchMessengerService } from '../src/scratch/redeem/scratch-messenger.service';
import { PAYOUT_APPLY_RESUME_REFUSED_MESSAGE, ScratchPayoutsService } from '../src/scratch/payouts/scratch-payouts.service';
import { ScratchOutletMessagesService } from '../src/scratch/payouts/scratch-outlet-messages.service';
import { ScratchApprovalsService } from '../src/scratch/approvals/scratch-approvals.service';
import { NoopScratchPayoutHook, ScratchPartProblemError, type ScratchPaidCard, type ScratchPaidHookResult, type ScratchPayoutHookContext, type ScratchReturnedCard } from '../src/scratch/payouts/scratch-payout-hook';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, serverOnly, startDisposableDb } from './support/disposable-postgres';
import { scratchApplyHarness } from './support/scratch-payout-background';
import { setScratchApplyStopForTests } from '../src/scratch/payouts/scratch-apply-stop';
import { recordedResultText } from '../src/scratch/tds/scratch-tds.rules';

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

class RecordingHook extends NoopScratchPayoutHook {
  paid: ScratchPaidCard[] = [];
  returned: ScratchReturnedCard[] = [];
  /** Throw inside this part's transaction (simulates a part that can't be saved). */
  failOnPart: number | null = null;
  async onPaid(ctx: ScratchPayoutHookContext, cards: ScratchPaidCard[]): Promise<ScratchPaidHookResult | void> {
    if (this.failOnPart === ctx.part.index) throw new UnprocessableEntityException(`simulated failure in part ${ctx.part.index}`);
    this.paid.push(...cards);
  }
  async onBankReturn(_ctx: ScratchPayoutHookContext, cards: ScratchReturnedCard[]): Promise<void> {
    this.returned.push(...cards);
  }
}

const dayCell = (offsetDays: number) => {
  const x = new Date(Date.now() + offsetDays * 86_400_000);
  return `${String(x.getUTCDate()).padStart(2, '0')}/${String(x.getUTCMonth() + 1).padStart(2, '0')}/${x.getUTCFullYear()}`;
};
const paidOn = () => dayCell(-1);
/** A valid UTR (Q4: ≥ 6 letters / digits only) derived from any text, e.g. a card number. */
const utrOf = (x: unknown) => `U${String(x).replace(/[^A-Za-z0-9]/g, '')}`.toUpperCase();

d(`Scratch payouts × real Postgres (B2) [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: ScratchPayoutsService;
  let msgs: ScratchOutletMessagesService;
  let hook: RecordingHook;
  let waSends: { templateName: string; bodyValues: string[] }[];
  let stored = new Map<string, Buffer>();
  let bg: ReturnType<typeof scratchApplyHarness>;
  let confirmAndRun: ReturnType<typeof scratchApplyHarness>['confirmAndRun'];

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 20 });
    prisma = db.prisma({ poolSize: 20 });
    waSends = [];
    const notifications = {
      sendTrackedWhatsappTemplate: jest.fn(async (p: { templateName: string; bodyValues: string[] }) => {
        waSends.push({ templateName: p.templateName, bodyValues: p.bodyValues });
        return { receiptId: null, requestId: `wa-${rid()}`, error: null };
      }),
    };
    const storage = {
      generateKey: (folder: string, name: string) => `${folder}/${rid()}-${name}`,
      uploadFile: jest.fn(async (buf: Buffer, key: string) => {
        stored.set(key, buf);
        return key;
      }),
      deleteFile: jest.fn(async (key: string) => void stored.delete(key)),
    };
    const ps = prisma as unknown as PrismaService;
    const messenger = new ScratchMessengerService(ps, notifications as never, { isWhatsappConfigured: () => true } as never);
    hook = new RecordingHook();
    void storage;
    bg = scratchApplyHarness(prisma, hook);
    svc = bg.svc;
    stored = bg.files;
    confirmAndRun = bg.confirmAndRun;
    msgs = new ScratchOutletMessagesService(ps, messenger);
    console.log(`[B2] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  /** One tenant with a CLOSED campaign (switched off, ended yesterday — OQ-9), one club, one rep, a redemption factory. */
  type Base = { t: string; repUserId: string; repId: string; gifsyId: string; gifsy: JwtPayload };
  /** `base`: a SECOND campaign in an existing tenant (same users). */
  async function tenant(opts: { credited?: boolean; base?: Base } = {}) {
    const t = opts.base?.t ?? `t${rid()}`;
    if (!opts.base) await prisma.client.create({
      data: {
        id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(),
        branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      },
    });
    let base = opts.base;
    if (!base) {
      const lvl = await prisma.salesHierarchyLevel.create({ data: { clientId: t, code: 'XSR', name: 'XSR', level: 1 } });
      const ru = `u_rep_${rid()}`;
      await prisma.user.create({ data: { id: ru, clientId: t, phone: `9${rid()}`, name: 'Rep', role: 'SALES_ISR', status: 'ACTIVE' } });
      const r0 = await prisma.salesUser.create({ data: { clientId: t, userId: ru, hierarchyLevelId: lvl.id, employeeCode: 'E-1' } });
      const gid = `u_g_${rid()}`;
      await prisma.user.create({ data: { id: gid, clientId: t, phone: `7${rid()}`, name: 'Gifsy Ops', role: 'GIFSY_ADMIN', status: 'ACTIVE' } });
      base = { t, repUserId: ru, repId: r0.id, gifsyId: gid, gifsy: { sub: gid, role: 'GIFSY_ADMIN', clientId: t, phone: '', name: 'G', assumed: true } as JwtPayload };
    }
    const { repUserId, gifsyId, gifsy } = base;
    const rep = { id: base.repId };
    const cardKey = opts.base ? `${t.slice(1, 4).toUpperCase()}Z` : t.slice(1, 5).toUpperCase();
    const campaign = await prisma.scratchCampaign.create({
      data: {
        clientId: t, code: `C${rid().slice(0, 4).toUpperCase()}`, name: 'Diwali', cardPrefix: 'PL', createdById: gifsyId, redemptionOn: false,
        startsAt: new Date(Date.now() - 10 * 86_400_000), endsAt: new Date(Date.now() - 86_400_000),
        settings: opts.credited === false ? {} : { whatsapp: { credited: { templateName: 'sc_credited', bodyVars: ['ref', 'totalAmount'] } } },
      },
    });
    const club = await prisma.scratchClub.create({ data: { clientId: t, campaignId: campaign.id, name: 'Gold', sortOrder: 1, minCases: 1, capPerOutlet: 6, hasCards: true } });
    const batch = await prisma.scratchStockBatch.create({
      data: { clientId: t, campaignId: campaign.id, source: 'FORM', lines: [], cardCount: 0, totalPaise: 0n, createdById: gifsyId },
    });
    let n = 0;
    let seq = 0;
    const redeem = async (amounts: bigint[], o: { upi?: string | null; approval?: 'APPROVED' | 'PENDING' | 'REJECTED'; outletId?: string } = {}) => {
      let outletId = o.outletId;
      if (!outletId) {
        const code = `O${rid()}`;
        const upi = o.upi === undefined ? `shop${rid()}@upi` : o.upi;
        const outlet = await prisma.scratchOutlet.create({
          data: {
            clientId: t, campaignId: campaign.id, outletCode: code, outletCodeKey: code.toUpperCase(), inList: true, nameSource: 'NONE',
            ...(upi ? { upiId: upi, upiKey: upi.toLowerCase(), upiCaptureMethod: 'MANUAL' as const, upiCapturedAt: new Date() } : {}),
          },
        });
        outletId = outlet.id;
      }
      const outlet = await prisma.scratchOutlet.findUniqueOrThrow({ where: { id: outletId } });
      const r = await prisma.scratchRedemption.create({
        data: {
          clientId: t, campaignId: campaign.id, outletId, clubId: club.id, ref: `SC-${campaign.code}-${String(++seq).padStart(6, '0')}`,
          redeemedByUserId: repUserId, redeemedBySalesUserId: rep.id, zoneKey: 'UNZONED', outletMobile: `98765${String(seq).padStart(5, '0')}`,
          casesBefore: 0, casesAfter: 10, cardCount: amounts.length, totalAmountPaise: amounts.reduce((s, a) => s + a, 0n),
          otpCodeId: `otp-${rid()}`, idempotencyKey: `k-${rid()}`, linkTokenHash: `h-${rid()}`, linkIssuedAt: new Date(), upiIdSnapshot: outlet.upiId,
        },
      });
      const cards: Awaited<ReturnType<typeof prisma.scratchCard.create>>[] = [];
      for (const [i, amountPaise] of amounts.entries()) {
        const approval = o.approval ?? 'APPROVED';
        cards.push(
          await prisma.scratchCard.create({
            data: {
              clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id,
              cardNumber: `PL-${cardKey}${String(n++).padStart(4, '0')}`,
              status: 'ISSUED', redemptionId: r.id, slot: i + 1, amountPaise, zoneKey: 'UNZONED', drawnAt: new Date(Date.now() + n),
              approvalStatus: approval, ...(approval !== 'PENDING' ? { approvedAt: new Date(), approvedById: gifsyId } : {}),
            },
          }),
        );
      }
      return { redemption: r, cards, outlet };
    };
    return { t, gifsy, campaign, club, redeem, base };
  }

  /** Read a downloaded payment file back as rows. */
  const rowsOf = (buf: Buffer) => {
    const wb = XLSX.read(buf, { type: 'buffer' });
    return XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  };
  /** A filled result file (default columns of the downloaded file). */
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

  it('export: claims only APPROVED + NONE/FAILED + UPI, lists "approved, no UPI — unpayable" loudly; re-download changes nothing', async () => {
    const w = await tenant();
    const ok = await w.redeem([5_000n, 10_000n]);
    const noUpi = await w.redeem([7_000n], { upi: null });
    const pending = await w.redeem([3_000n], { approval: 'PENDING' });
    const rejected = await w.redeem([2_000n], { approval: 'REJECTED' });

    const ov = await svc.overview(w.gifsy, w.campaign.id);
    expect(ov.totals.eligible).toEqual({ cards: 2, amountPaise: 15_000 });
    expect(ov.totals.unpayable).toEqual({ cards: 1, amountPaise: 7_000 });
    expect(ov.unpayableNote).toMatch(/Approved, no UPI — unpayable: 1 card \(₹70\.00\)/);
    expect(ov.unpayable.map((x) => x.cardNumber)).toEqual([noUpi.cards[0].cardNumber]);

    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    expect(e.export).toMatchObject({ code: `PAY-${w.campaign.code}-1`, cardCount: 2, totalPaise: 15_000 });
    expect(e.unpayable.note).toMatch(/unpayable: 1 card/);
    const cards = await prisma.scratchCard.findMany({ where: { campaignId: w.campaign.id }, orderBy: { cardNumber: 'asc' } });
    const st = Object.fromEntries(cards.map((c) => [c.id, c.payoutStatus]));
    expect(st[ok.cards[0].id]).toBe('EXPORTED');
    expect(st[noUpi.cards[0].id]).toBe('NONE');
    expect(st[pending.cards[0].id]).toBe('NONE');
    expect(st[rejected.cards[0].id]).toBe('NONE');
    const lines = await prisma.scratchPayoutExportCard.findMany({ where: { exportId: e.export.id } });
    expect(lines.map((l) => l.upiSnapshot).every((u) => u === ok.outlet.upiId)).toBe(true);
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchPayoutExport', entityId: e.export.id, action: 'EXPORT' } })).toBe(1);

    const before = await prisma.scratchCard.findMany({ where: { campaignId: w.campaign.id }, select: { id: true, payoutStatus: true, updatedAt: true } });
    const r1 = await download(w.gifsy, e.export.id);
    const r2 = await download(w.gifsy, e.export.id);
    expect(r1).toEqual(r2);
    expect(r1.map((r) => r['Card number']).sort()).toEqual(ok.cards.map((c) => c.cardNumber).sort());
    expect(r1[0]).toMatchObject({ 'Export code': e.export.code, 'UPI ID': ok.outlet.upiId, 'Redemption ref': ok.redemption.ref });
    const after = await prisma.scratchCard.findMany({ where: { campaignId: w.campaign.id }, select: { id: true, payoutStatus: true, updatedAt: true } });
    expect(after).toEqual(before);

    // Nothing left to pay ⇒ 422 with the unpayable count, no empty export.
    await expect(svc.createExport(w.gifsy, w.campaign.id, {})).rejects.toThrow(/No card is ready to pay .*unpayable: 1 card/);
    expect(await prisma.scratchPayoutExport.count({ where: { campaignId: w.campaign.id } })).toBe(1);
  });

  itServer('two concurrent exports never claim the same card', async () => {
    const w = await tenant();
    for (let i = 0; i < 15; i++) await w.redeem([1_000n, 2_000n]);
    const res = await Promise.allSettled([1, 2, 3, 4].map(() => svc.createExport(w.gifsy, w.campaign.id, { maxRows: 10 })));
    const ok = res.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof svc.createExport>>> => r.status === 'fulfilled');
    for (const r of res) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(UnprocessableEntityException);
    expect(ok.reduce((s, r) => s + r.value.export.cardCount, 0)).toBe(30);
    const lines = await prisma.scratchPayoutExportCard.findMany({ where: { clientId: w.t } });
    expect(lines).toHaveLength(30);
    expect(new Set(lines.map((l) => l.cardId)).size).toBe(30);
    const seqs = (await prisma.scratchPayoutExport.findMany({ where: { campaignId: w.campaign.id } })).map((x) => x.seq).sort();
    expect(seqs).toEqual([1, 2, 3]);
  });

  itTwoConnections('import: EXPORTED → PAID / FAILED, RECONCILED, idempotent by fileSha256, CREDITED once with the paid total, after close', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n, 10_000n]);
    const b = await w.redeem([4_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    const file = resultFile(
      fill(rows, (r) =>
        r['Card number'] === b.cards[0].cardNumber
          ? { Status: 'FAILED', 'Failure reason': 'file not sent to bank' }
          : { Status: 'PAID', UTR: `UTR${String(r['Card number']).slice(-4)}`, 'Paid on': paidOn() },
      ),
    );
    hook.paid = [];
    const { preview, result } = await apply(w.gifsy, w.campaign.id, file);
    expect(preview.counts).toMatchObject({ paid: 2, failed: 1, refused: 0 });
    expect(preview.tdsNotes[0]).toMatch(/194R recording is not switched on yet/);
    expect(result).toMatchObject({ alreadyImported: false, paid: 2, failed: 1, paidPaise: 15_000, creditedQueued: 1, reconciled: [e.export.code] });
    expect(hook.paid.map((p) => p.cardNumber).sort()).toEqual(a.cards.map((c) => c.cardNumber).sort());
    expect(hook.paid[0]).toMatchObject({ upi: a.outlet.upiId, exportCode: e.export.code });
    const exp = await prisma.scratchPayoutExport.findUniqueOrThrow({ where: { id: e.export.id } });
    expect(exp.status).toBe('RECONCILED');
    const ca = await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } });
    expect(ca).toMatchObject({ payoutStatus: 'PAID', currentExportId: e.export.id });
    expect(ca.utr).toMatch(/^UTR/);
    const cb = await prisma.scratchCard.findUniqueOrThrow({ where: { id: b.cards[0].id } });
    expect(cb).toMatchObject({ payoutStatus: 'FAILED', payoutFailureReason: 'file not sent to bank' });
    // CREDITED: a (both paid) yes; b (all failed) no.
    expect(await prisma.scratchMessage.count({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } })).toBe(1);
    expect(await prisma.scratchMessage.count({ where: { redemptionId: b.redemption.id, kind: 'CREDITED' } })).toBe(0);

    // Same file twice ⇒ every row "already done" (per-row idempotency), nothing written, same import record.
    const audits = await prisma.auditLog.count({ where: { entityType: 'ScratchCard' } });
    const p2 = await svc.importPreview(w.gifsy, w.campaign.id, file);
    expect(p2.alreadyImported?.text).toMatch(/uploaded before .*only the rows that were not applied yet/);
    expect(p2.counts).toMatchObject({ paid: 0, failed: 0, alreadyDone: 3 });
    const again = await confirmAndRun(w.gifsy, w.campaign.id, file, preview.fileSha256);
    expect(again).toMatchObject({ alreadyImported: true, importId: result.importId, paid: 0, failed: 0, alreadyDone: 3, partsFailed: 0 });
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchCard' } })).toBe(audits);
    expect(await prisma.scratchPayoutImport.count({ where: { campaignId: w.campaign.id } })).toBe(1);
    expect((await prisma.scratchPayoutImport.findUniqueOrThrow({ where: { id: result.importId } })).applied).toBe(3);
    expect(await prisma.scratchMessage.count({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } })).toBe(1);

    // The drain sends the CREDITED message with the PAID total from the DB.
    const messenger = (msgs as unknown as { messenger: ScratchMessengerService }).messenger;
    const before = waSends.length;
    await messenger.drainQueued();
    expect(waSends.slice(before)).toContainEqual({ templateName: 'sc_credited', bodyValues: [a.redemption.ref, '₹150.00'] });
  });

  itServer('the same file confirmed several times at once ⇒ never double-applied (409 "already running" or "already done")', async () => {
    const w = await tenant();
    for (let i = 0; i < 6; i++) await w.redeem([5_000n, 6_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const file = resultFile(fill(await download(w.gifsy, e.export.id), (r) => ({ Status: 'PAID', UTR: utrOf(r['Card number']), 'Paid on': paidOn() })));
    const p = await svc.importPreview(w.gifsy, w.campaign.id, file);
    svc.importPartSize = 2;
    hook.paid = [];
    let res: PromiseSettledResult<Awaited<ReturnType<typeof confirmAndRun>>>[];
    try {
      res = await Promise.allSettled([1, 2, 3, 4].map(() => confirmAndRun(w.gifsy, w.campaign.id, file, p.fileSha256)));
    } finally {
      svc.importPartSize = 500;
    }
    const ok = res.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof confirmAndRun>>> => r.status === 'fulfilled');
    for (const r of res) if (r.status === 'rejected') expect(String(r.reason?.message)).toMatch(/already running/);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(ok.reduce((s, r) => s + r.value.paid, 0)).toBe(12);
    expect(new Set(ok.map((r) => r.value.importId)).size).toBe(1);
    expect(await prisma.scratchPayoutImport.count({ where: { campaignId: w.campaign.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchCard', metadata: { path: ['campaignId'], equals: w.campaign.id } } })).toBe(12);
    expect(new Set(hook.paid.map((x) => x.cardId)).size).toBe(12);
    expect(hook.paid).toHaveLength(12);
    expect(await prisma.scratchMessage.count({ where: { campaignId: w.campaign.id, kind: 'CREDITED' } })).toBe(6);
  });

  itTwoConnections('import in PARTS: every part applies; a failed part 2 rolls back only itself (listed loudly); the same file again applies only part 2', async () => {
    const w = await tenant();
    const reds = [await w.redeem([1_000n, 2_000n]), await w.redeem([3_000n, 4_000n]), await w.redeem([5_000n, 6_000n])];
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const file = resultFile(fill(await download(w.gifsy, e.export.id), (r) => ({ Status: 'PAID', UTR: `P${utrOf(r['Card number'])}`, 'Paid on': paidOn() })));
    svc.importPartSize = 2; // 3 redemptions × 2 cards ⇒ exactly 3 parts, a redemption never split
    hook.paid = [];
    hook.failOnPart = 2;
    try {
      const p = await svc.importPreview(w.gifsy, w.campaign.id, file);
      expect(p).toMatchObject({ parts: 3, partSize: 2, maxRows: 50_000 });
      const r1 = await confirmAndRun(w.gifsy, w.campaign.id, file, p.fileSha256);
      expect(r1).toMatchObject({ alreadyImported: false, paid: 4, partsFailed: 1, notApplied: 2 });
      expect(r1.parts.map((x) => [x.part, x.ok, x.applied])).toEqual([[1, true, 2], [2, false, 0], [3, true, 2]]);
      expect(r1.parts[1].error).toMatch(/simulated failure in part 2/);
      expect(r1.partsNote).toMatch(/1 part of 3 could not be saved\. 2 rows were NOT applied .*Upload the same file again/);
      expect(r1.message).toMatch(/1 part of 3 could not be saved/);
      const failedRows = (r1.skipped as { code?: string; rowNumber: number; reason: string }[]).filter((s) => s.code === 'PART_FAILED');
      expect(failedRows.map((s) => s.rowNumber)).toEqual(r1.parts[1].rowNumbers);
      expect(failedRows[0].reason).toMatch(/part 2 of 3 of this file could not be saved \(simulated failure in part 2\)/);
      // Parts 1 and 3 applied (whole redemptions); part 2's redemption untouched.
      const cards = await prisma.scratchCard.findMany({ where: { campaignId: w.campaign.id } });
      const byRed = (rid0: string) => cards.filter((c) => c.redemptionId === rid0).map((c) => c.payoutStatus);
      const states = reds.map((x) => byRed(x.redemption.id).join(','));
      expect(states.filter((s0) => s0 === 'PAID,PAID')).toHaveLength(2);
      expect(states.filter((s0) => s0 === 'EXPORTED,EXPORTED')).toHaveLength(1);
      expect(await prisma.scratchMessage.count({ where: { campaignId: w.campaign.id, kind: 'CREDITED' } })).toBe(2);
      expect((await prisma.scratchPayoutExport.findUniqueOrThrow({ where: { id: e.export.id } })).status).toBe('OPEN');
      expect(hook.paid).toHaveLength(4);

      // Re-upload the SAME file ⇒ only part 2's rows; the rest "already done".
      hook.failOnPart = null;
      const p2 = await svc.importPreview(w.gifsy, w.campaign.id, file);
      expect(p2.counts).toMatchObject({ paid: 2, alreadyDone: 4 });
      const r2 = await confirmAndRun(w.gifsy, w.campaign.id, file, p2.fileSha256);
      expect(r2).toMatchObject({ alreadyImported: true, importId: r1.importId, paid: 2, alreadyDone: 4, partsFailed: 0, reconciled: [e.export.code] });
      expect((await prisma.scratchCard.findMany({ where: { campaignId: w.campaign.id } })).every((c) => c.payoutStatus === 'PAID')).toBe(true);
      // Exactly once everywhere: one card audit per card, one CREDITED per redemption, one hook call per card, one record.
      const cardAudits = await prisma.auditLog.findMany({ where: { entityType: 'ScratchCard', metadata: { path: ['campaignId'], equals: w.campaign.id } } });
      expect(cardAudits).toHaveLength(6);
      expect(new Set(cardAudits.map((a) => a.entityId)).size).toBe(6);
      // A redemption's cards were always applied in the same part.
      for (const x of reds) {
        const parts = new Set(cardAudits.filter((a) => x.cards.some((c) => c.id === a.entityId)).map((a) => (a.metadata as { part: number }).part));
        expect(parts.size).toBe(1);
      }
      expect(await prisma.scratchMessage.count({ where: { campaignId: w.campaign.id, kind: 'CREDITED' } })).toBe(3);
      for (const x of reds) expect(await prisma.scratchMessage.count({ where: { redemptionId: x.redemption.id, kind: 'CREDITED' } })).toBe(1);
      expect(hook.paid).toHaveLength(6);
      expect(new Set(hook.paid.map((x) => x.cardId)).size).toBe(6);
      const imp = await prisma.scratchPayoutImport.findUniqueOrThrow({ where: { id: r1.importId } });
      expect(imp).toMatchObject({ applied: 6, totalPaise: 21_000n });
      expect(await prisma.scratchPayoutImport.count({ where: { campaignId: w.campaign.id } })).toBe(1);
      // One IMPORT audit row per confirm, with its per-part outcomes.
      const runs = await prisma.auditLog.findMany({ where: { entityType: 'ScratchPayoutImport', entityId: r1.importId, action: 'IMPORT' }, orderBy: { createdAt: 'asc' } });
      expect(runs).toHaveLength(2);
      expect(runs[0].newValues as Record<string, unknown>).toMatchObject({ state: 'DONE', partsFailed: 1, result: expect.objectContaining({ partsFailed: 1, parts: expect.any(Array) }) });
      // A third upload changes nothing.
      const r3 = await confirmAndRun(w.gifsy, w.campaign.id, file, p2.fileSha256);
      expect(r3).toMatchObject({ paid: 0, alreadyDone: 6 });
    } finally {
      svc.importPartSize = 500;
      hook.failOnPart = null;
    }
  });

  itTwoConnections('FAILED → PAID correction: NO reason needed (Q7) — no open export ⇒ PAID on the FAILED export, audited, CREDITED; refused while in a newer open export', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    const b = await w.redeem([7_000n]);
    const e1 = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows1 = await download(w.gifsy, e1.export.id);
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'FAILED', 'Failure reason': 'bank timeout' }))));
    expect(await prisma.scratchMessage.count({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } })).toBe(0);
    const onlyA = rows1.filter((r) => r['Card number'] === a.cards[0].cardNumber);

    // Owner 2026-12-03 (Q7): no reason needed — applied as a correction, listed in the preview.
    hook.paid = [];
    const fix = await apply(w.gifsy, w.campaign.id, resultFile(fill(onlyA, () => ({ Status: 'PAID', UTR: 'LATE00001', 'Paid on': paidOn(), 'Failure reason': '' }))));
    expect(fix.preview.skipped).toEqual([]);
    expect(fix.preview.counts).toMatchObject({ paid: 1, corrected: 1, correctedPaise: 5_000 });
    expect(fix.preview.corrections).toEqual([
      expect.objectContaining({ action: 'CORRECT', exportCode: e1.export.code, notes: [`Correction: was FAILED in ${e1.export.code} (bank timeout), now PAID`] }),
    ]);
    expect(fix.result).toMatchObject({ paid: 1, corrected: 1, paidPaise: 5_000, creditedQueued: 1 });
    expect(fix.result.message).toMatch(/1 correction failed → paid/);
    const ca = await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } });
    expect(ca).toMatchObject({ payoutStatus: 'PAID', utr: 'LATE00001', payoutFailureReason: null, currentExportId: e1.export.id });
    const m = await prisma.scratchPayoutExportCard.findFirstOrThrow({ where: { exportId: e1.export.id, cardId: ca.id } });
    expect(m).toMatchObject({ outcome: 'PAID', importId: fix.result.importId, utr: 'LATE00001' });
    expect(hook.paid).toEqual([expect.objectContaining({ cardId: ca.id, exportCode: e1.export.code, utr: 'LATE00001', correctionReason: null })]);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'ScratchCard', entityId: ca.id, metadata: { path: ['source'], equals: 'payout-import:failed-to-paid-correction' } } });
    expect(audit.oldValues).toMatchObject({ payoutStatus: 'FAILED', payoutFailureReason: 'bank timeout', exportOutcome: 'FAILED' });
    expect(audit.newValues).toMatchObject({ payoutStatus: 'PAID', utr: 'LATE00001', correction: 'FAILED_TO_PAID', correctionReason: null });
    expect(await prisma.scratchMessage.count({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } })).toBe(1);

    // B: re-exported (newer OPEN export) ⇒ a correction naming the old export is the two-exports refusal.
    const e2 = await svc.createExport(w.gifsy, w.campaign.id, {});
    expect(e2.export.cardCount).toBe(1);
    const onlyB = rows1.filter((r) => r['Card number'] === b.cards[0].cardNumber);
    const twice = await apply(w.gifsy, w.campaign.id, resultFile(fill(onlyB, () => ({ Status: 'PAID', UTR: 'LATE00002', 'Paid on': paidOn(), 'Failure reason': 'bank says paid' }))));
    expect(twice.preview.skipped).toEqual([
      expect.objectContaining({ code: 'TWO_EXPORTS', reason: `card is in two unreconciled exports (${e1.export.code} marked failed, ${e2.export.code} open) — check the bank did not pay twice` }),
    ]);
    expect(twice.result.paid).toBe(0);
    expect(await prisma.scratchCard.findUniqueOrThrow({ where: { id: b.cards[0].id } })).toMatchObject({ payoutStatus: 'EXPORTED', currentExportId: e2.export.id });
  });

  itTwoConnections('two unreconciled exports: FAILED → re-export → the OLD file says PAID ⇒ refused with the exact wording, nothing changes', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    const e1 = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows1 = await download(w.gifsy, e1.export.id);
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'FAILED', 'Failure reason': 'file not sent to bank' }))));
    const e2 = await svc.createExport(w.gifsy, w.campaign.id, {});
    expect(e2.export).toMatchObject({ cardCount: 1, reExported: 1 });
    expect(e2.message).toMatch(/failed earlier and are being paid again/);
    // The bank paid PAY-1 after all.
    const late = resultFile(fill(rows1, () => ({ Status: 'PAID', UTR: 'UTRLATE', 'Paid on': paidOn() })));
    const { preview, result } = await apply(w.gifsy, w.campaign.id, late);
    const want = `card is in two unreconciled exports (${e1.export.code} marked failed, ${e2.export.code} open) — check the bank did not pay twice`;
    expect(preview.skipped).toEqual([expect.objectContaining({ kind: 'REFUSED', code: 'TWO_EXPORTS', reason: want })]);
    expect(result.paid).toBe(0);
    const c = await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } });
    expect(c).toMatchObject({ payoutStatus: 'EXPORTED', currentExportId: e2.export.id, utr: null });
  });

  itTwoConnections('bank return: a plain FAILED on a PAID card is refused (Q3); RETURNED needs a reason, calls the void hook point, keeps the returned UTR; then re-export', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    const e1 = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows1 = await download(w.gifsy, e1.export.id);
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'PAID', UTR: 'utr 000 001', 'Paid on': paidOn() }))));
    expect(await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } })).toMatchObject({ payoutStatus: 'PAID', utr: 'UTR000001' }); // normalised
    // Q3: FAILED (with or without a reason) on a PAID card ⇒ refused with the plain words, nothing changes.
    for (const reason of ['', 'account closed']) {
      const stale = await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'FAILED', UTR: '', 'Failure reason': reason }))));
      expect(stale.result.skipped).toEqual([expect.objectContaining({ kind: 'REFUSED', reason: 'card is paid — write RETURNED if the bank sent the money back' })]);
    }
    // RETURNED with no reason ⇒ refused.
    const noReason = await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'RETURNED', UTR: '', 'Failure reason': '' }))));
    expect(noReason.result.skipped).toEqual([expect.objectContaining({ kind: 'REFUSED', reason: expect.stringMatching(/needs a "Failure reason"/) })]);
    expect((await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } })).payoutStatus).toBe('PAID');
    // RETURNED with a reason ⇒ FAILED + hook; the preview lists every return in full.
    hook.returned = [];
    const ret = await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'Returned', UTR: '', 'Failure reason': 'account closed' }))));
    expect(ret.preview.returns).toEqual([expect.objectContaining({ action: 'RETURN', cardNumber: a.cards[0].cardNumber, exportCode: e1.export.code, utr: 'UTR000001', reason: 'account closed' })]);
    expect(ret.result).toMatchObject({ returned: 1, returnedPaise: 5_000 });
    // The membership keeps the RETURNED UTR (Q4).
    expect(await prisma.scratchPayoutExportCard.findFirstOrThrow({ where: { exportId: e1.export.id, cardId: a.cards[0].id } })).toMatchObject({ outcome: 'FAILED', utr: 'UTR000001' });
    expect(hook.returned).toEqual([expect.objectContaining({ cardId: a.cards[0].id, reason: 'account closed', exportCode: e1.export.code })]);
    const c = await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } });
    expect(c).toMatchObject({ payoutStatus: 'FAILED', payoutFailureReason: 'account closed', utr: null, paidAt: null });
    const audit = await prisma.auditLog.findFirst({ where: { entityType: 'ScratchCard', entityId: c.id, newValues: { path: ['reason'], equals: 'account closed' } } });
    expect(audit?.oldValues).toMatchObject({ payoutStatus: 'PAID', utr: 'UTR000001', returnedUtr: 'UTR000001' });
    // Re-export picks it up again (FAILED is eligible).
    const e2 = await svc.createExport(w.gifsy, w.campaign.id, {});
    expect(e2.export).toMatchObject({ cardCount: 1, reExported: 1 });
    expect((await prisma.scratchCard.findUniqueOrThrow({ where: { id: c.id } })).payoutStatus).toBe('EXPORTED');
  });

  itTwoConnections('UPI correction: blocked while EXPORTED, unique clash 409, then refreshes non-PAID snapshots with an audit row', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    const other = await w.redeem([1_000n], { approval: 'PENDING' });
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    await expect(svc.correctUpi(w.gifsy, w.campaign.id, a.outlet.id, { newUpiId: 'fixed@okhdfc', reason: 'outlet typed it wrong' })).rejects.toThrow(
      new RegExp(`in payment file ${e.export.code} — import its result first`),
    );
    const look = await svc.outletLookup(w.gifsy, w.campaign.id, a.outlet.outletCode);
    expect(look).toMatchObject({ canCorrect: false, blockingExports: [e.export.code] });
    await apply(w.gifsy, w.campaign.id, resultFile(fill(await download(w.gifsy, e.export.id), () => ({ Status: 'FAILED', 'Failure reason': 'invalid VPA' }))));
    // Another outlet's UPI ⇒ 409.
    await expect(svc.correctUpi(w.gifsy, w.campaign.id, a.outlet.id, { newUpiId: other.outlet.upiId!.toUpperCase(), reason: 'outlet typed it wrong' })).rejects.toBeInstanceOf(
      ConflictException,
    );
    const r = await svc.correctUpi(w.gifsy, w.campaign.id, a.outlet.id, { newUpiId: 'fixed@okhdfc', reason: 'outlet typed it wrong' });
    expect(r).toMatchObject({ previousUpiId: a.outlet.upiId, upiId: 'fixed@okhdfc', redemptionsRefreshed: 1 });
    const o = await prisma.scratchOutlet.findUniqueOrThrow({ where: { id: a.outlet.id } });
    expect(o).toMatchObject({ upiId: 'fixed@okhdfc', upiKey: 'fixed@okhdfc', upiCaptureMethod: 'GIFSY_CORRECTION', upiPrevious: a.outlet.upiId, upiCorrectionReason: 'outlet typed it wrong' });
    expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: a.redemption.id } })).upiIdSnapshot).toBe('fixed@okhdfc');
    const audit = await prisma.auditLog.findFirst({ where: { entityType: 'ScratchOutlet', entityId: o.id } });
    expect(audit).toMatchObject({ action: 'UPDATE', oldValues: { upiId: a.outlet.upiId }, newValues: expect.objectContaining({ upiId: 'fixed@okhdfc', reason: 'outlet typed it wrong' }) });
    // Re-export pays the NEW UPI; the old membership keeps the UPI it was sent to.
    const e2 = await svc.createExport(w.gifsy, w.campaign.id, {});
    const lines = await prisma.scratchPayoutExportCard.findMany({ where: { cardId: a.cards[0].id }, orderBy: { createdAt: 'asc' } });
    expect(lines.map((l) => l.upiSnapshot)).toEqual([a.outlet.upiId, 'fixed@okhdfc']);
    expect(e2.export.cardCount).toBe(1);
    // A PAID redemption keeps its snapshot.
    await apply(w.gifsy, w.campaign.id, resultFile(fill(await download(w.gifsy, e2.export.id), () => ({ Status: 'PAID', UTR: 'UTR000009', 'Paid on': paidOn() }))));
    await svc.correctUpi(w.gifsy, w.campaign.id, a.outlet.id, { newUpiId: 'again@okaxis', reason: 'second correction' });
    expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: a.redemption.id } })).upiIdSnapshot).toBe('fixed@okhdfc');
    // An outlet that never gave a UPI can't be "corrected".
    const none = await w.redeem([1_000n], { upi: null });
    await expect(svc.correctUpi(w.gifsy, w.campaign.id, none.outlet.id, { newUpiId: 'x1@upi', reason: 'outlet asked by phone' })).rejects.toThrow(/has not given a UPI ID yet/);
  });

  itServer('CREDITED exactly once when two imports pay the two cards of one redemption at the same time; a later payment is "paid after credited"', async () => {
    const w = await tenant();
    for (let round = 0; round < 4; round++) {
      const a = await w.redeem([3_000n, 4_000n]);
      const e = await svc.createExport(w.gifsy, w.campaign.id, {});
      const rows = await download(w.gifsy, e.export.id);
      const f1 = resultFile(fill(rows.filter((r) => r['Card number'] === a.cards[0].cardNumber), () => ({ Status: 'PAID', UTR: `X${rid()}`, 'Paid on': paidOn() })));
      const f2 = resultFile(fill(rows.filter((r) => r['Card number'] === a.cards[1].cardNumber), () => ({ Status: 'PAID', UTR: `Y${rid()}`, 'Paid on': paidOn() })));
      const [p1, p2] = await Promise.all([svc.importPreview(w.gifsy, w.campaign.id, f1), svc.importPreview(w.gifsy, w.campaign.id, f2)]);
      // One import per campaign at a time: a concurrent confirm gets 409 "already running" — then it is simply re-sent.
      const res = await Promise.allSettled([confirmAndRun(w.gifsy, w.campaign.id, f1, p1.fileSha256), confirmAndRun(w.gifsy, w.campaign.id, f2, p2.fileSha256)]);
      for (const [i, r] of res.entries()) {
        if (r.status === 'fulfilled') continue;
        expect(String(r.reason?.message)).toMatch(/already running/);
        const [f, pv] = i === 0 ? [f1, p1] : [f2, p2];
        await confirmAndRun(w.gifsy, w.campaign.id, f, pv.fileSha256);
      }
      const m = await prisma.scratchMessage.findMany({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } });
      expect(m).toHaveLength(1);
      expect(m[0].bodyVarsRef).toMatchObject({ paidCards: 2, paidTotalPaise: '7000' });
    }
    // One card paid, the other failed ⇒ CREDITED with the paid one; the failed card re-paid later ⇒ no second message.
    const b = await w.redeem([1_000n, 2_000n]);
    const e1 = await svc.createExport(w.gifsy, w.campaign.id, {});
    await apply(
      w.gifsy,
      w.campaign.id,
      resultFile(
        fill(await download(w.gifsy, e1.export.id), (r) =>
          r['Card number'] === b.cards[0].cardNumber ? { Status: 'PAID', UTR: 'BBB00001', 'Paid on': paidOn() } : { Status: 'FAILED', 'Failure reason': 'bank down' },
        ),
      ),
    );
    // Q8: "paid after the credited message" is measured against the SENT time — send it first.
    await (msgs as unknown as { messenger: ScratchMessengerService }).messenger.drainQueued();
    expect(await prisma.scratchMessage.findFirstOrThrow({ where: { redemptionId: b.redemption.id, kind: 'CREDITED' } })).toMatchObject({ status: 'SENT' });
    const e2 = await svc.createExport(w.gifsy, w.campaign.id, {});
    const late = await apply(w.gifsy, w.campaign.id, resultFile(fill(await download(w.gifsy, e2.export.id), () => ({ Status: 'PAID', UTR: 'BBB00002', 'Paid on': paidOn() }))));
    expect(late.preview.toApply[0].paidAfterCredited).toBe(true);
    expect(late.result.paidAfterCredited).toEqual([b.cards[1].cardNumber]);
    expect(await prisma.scratchMessage.count({ where: { redemptionId: b.redemption.id, kind: 'CREDITED' } })).toBe(1);
    const ov = await svc.overview(w.gifsy, w.campaign.id);
    expect(ov.paidAfterCredited.map((x) => x.cardNumber)).toEqual([b.cards[1].cardNumber]);
  });

  itTwoConnections('CREDITED waits for every approval: one card paid, the last PENDING card rejected later ⇒ the approval queues CREDITED once', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    // Second card of the SAME redemption still pending approval.
    const pendingCard = await prisma.scratchCard.create({
      data: {
        clientId: w.t, campaignId: w.campaign.id, clubId: w.club.id, stockBatchId: a.cards[0].stockBatchId, cardNumber: `PL-P${rid().toUpperCase()}`,
        status: 'ISSUED', redemptionId: a.redemption.id, slot: 2, amountPaise: 9_000n, zoneKey: 'UNZONED', drawnAt: new Date(), approvalStatus: 'PENDING',
      },
    });
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    expect(e.export.cardCount).toBe(1);
    await apply(w.gifsy, w.campaign.id, resultFile(fill(await download(w.gifsy, e.export.id), () => ({ Status: 'PAID', UTR: 'PPP00001', 'Paid on': paidOn() }))));
    expect(await prisma.scratchMessage.count({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } })).toBe(0); // 1 card pending
    const messenger = (msgs as unknown as { messenger: ScratchMessengerService }).messenger;
    const approvals = new ScratchApprovalsService(prisma as unknown as PrismaService, messenger);
    await approvals.decideOne(w.gifsy, pendingCard.id, 'REJECTED', 'not a real outlet');
    const m = await prisma.scratchMessage.findMany({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } });
    expect(m).toHaveLength(1);
    expect(m[0].bodyVarsRef).toMatchObject({ paidCards: 1, paidTotalPaise: '5000' });
  });

  itTwoConnections('"Send now": a CREDITED message NOT sent (template missing) is listed, re-sent once, never duplicated', async () => {
    const w = await tenant({ credited: false });
    const a = await w.redeem([5_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    await apply(w.gifsy, w.campaign.id, resultFile(fill(await download(w.gifsy, e.export.id), () => ({ Status: 'PAID', UTR: 'SSS00001', 'Paid on': paidOn() }))));
    const messenger = (msgs as unknown as { messenger: ScratchMessengerService }).messenger;
    await messenger.drainQueued();
    const first = await prisma.scratchMessage.findFirstOrThrow({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } });
    expect(first.status).toBe('NOT_CONFIGURED');
    const list = await msgs.listUnsent(w.gifsy, w.campaign.id);
    expect(list.items).toEqual([expect.objectContaining({ messageId: first.id, kind: 'CREDITED', status: 'NOT_CONFIGURED', ref: a.redemption.ref })]);
    await prisma.scratchCampaign.update({ where: { id: w.campaign.id }, data: { settings: { whatsapp: { credited: { templateName: 'sc_credited', bodyVars: ['totalAmount'] } } } } });
    const res = await Promise.allSettled([msgs.sendNow(w.gifsy, w.campaign.id, first.id), msgs.sendNow(w.gifsy, w.campaign.id, first.id)]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const ok = res.find((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof msgs.sendNow>>> => r.status === 'fulfilled')!;
    expect(ok.value.outcome.status).toBe('SENT');
    const all = await prisma.scratchMessage.findMany({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } });
    expect(all.filter((m) => m.status === 'SENT')).toHaveLength(1);
    await expect(msgs.sendNow(w.gifsy, w.campaign.id, first.id)).rejects.toThrow(/already sent/);
    expect((await msgs.listUnsent(w.gifsy, w.campaign.id)).items).toEqual([]);
  });

  // ── owner decisions 2026-12-03 (dual money audit: stale re-saved files, double-pay, 194R) ─────────────────────────

  itTwoConnections('stale re-saved file (Q2/Q3/Q4): paid PAY-1 → RETURNED → re-paid PAY-2; the old PAY-1 rows can never un-pay or re-pay the card', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    const e1 = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows1 = await download(w.gifsy, e1.export.id);
    const paid1 = fill(rows1, () => ({ Status: 'PAID', UTR: 'FIRST00001', 'Paid on': paidOn() }));
    await apply(w.gifsy, w.campaign.id, resultFile(paid1));
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'RETURNED', 'Failure reason': 'account closed' }))));
    const e2 = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows2 = await download(w.gifsy, e2.export.id);
    // Q4: the RETURNED UTR can't pay the card again (even from the new file).
    const reuse = await apply(w.gifsy, w.campaign.id, resultFile(fill(rows2, () => ({ Status: 'PAID', UTR: 'first 00001', 'Paid on': paidOn() }))));
    expect(reuse.preview.skipped).toEqual([expect.objectContaining({ kind: 'REFUSED', reason: expect.stringMatching(new RegExp(`UTR FIRST00001 is the payment of card ${a.cards[0].cardNumber} that the bank RETURNED \\(${e1.export.code}\\)`)) })]);
    expect(reuse.result.paid).toBe(0);
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows2, () => ({ Status: 'PAID', UTR: 'SECOND0002', 'Paid on': paidOn() }))));
    expect(await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } })).toMatchObject({ payoutStatus: 'PAID', utr: 'SECOND0002', currentExportId: e2.export.id });

    // The old PAY-1 file re-saved WITHOUT the export code (a different file to the system): refused (two memberships).
    const noCode = (rs: Record<string, unknown>[]) => rs.map((r) => ({ ...r, 'Export code': '' }));
    const stalePaid = await apply(w.gifsy, w.campaign.id, resultFile(noCode(fill(rows1, () => ({ Status: 'PAID', UTR: 'FIRST00001', 'Paid on': paidOn(), Note: 'resaved' })))));
    expect(stalePaid.preview.skipped).toEqual([
      expect.objectContaining({ kind: 'REFUSED', reason: expect.stringMatching(/^This card has been in more than one payment file — fill in the Export code/) }),
    ]);
    const staleFailed = await apply(w.gifsy, w.campaign.id, resultFile(noCode(fill(rows1, () => ({ Status: 'FAILED', 'Failure reason': 'bank down' })))));
    expect(staleFailed.preview.skipped[0].reason).toMatch(/fill in the Export code/);
    // With PAY-2's code a FAILED row is refused (Q3) — only RETURNED could un-pay it.
    const staleOnPaid = await apply(w.gifsy, w.campaign.id, resultFile(fill(rows2, () => ({ Status: 'FAILED', 'Failure reason': 'bank down' }))));
    expect(staleOnPaid.preview.skipped).toEqual([expect.objectContaining({ reason: 'card is paid — write RETURNED if the bank sent the money back' })]);
    const c = await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } });
    expect(c).toMatchObject({ payoutStatus: 'PAID', utr: 'SECOND0002' });
    // Every membership carries the right UTR: PAY-1 = returned UTR (FAILED), PAY-2 = paid UTR.
    const ms = await prisma.scratchPayoutExportCard.findMany({ where: { cardId: c.id }, orderBy: { createdAt: 'asc' } });
    expect(ms.map((m) => [m.outcome, m.utr])).toEqual([['FAILED', 'FIRST00001'], ['PAID', 'SECOND0002']]);
  });

  itTwoConnections('Q4 UTR checks: repeated in the file, already recorded for another card (live paid), or not ≥ 6 letters / digits ⇒ refused', async () => {
    const w = await tenant();
    const a = await w.redeem([1_000n]);
    const b = await w.redeem([2_000n]);
    const c = await w.redeem([3_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    const card = (r: Record<string, unknown>) => String(r['Card number']);
    // a + b share a UTR; c has a short one.
    const dup = await apply(
      w.gifsy,
      w.campaign.id,
      resultFile(fill(rows, (r) => ({ Status: 'PAID', 'Paid on': paidOn(), UTR: card(r) === c.cards[0].cardNumber ? 'AB-12' : 'SAME000001' }))),
    );
    expect(dup.result.paid).toBe(0);
    const byCard = new Map(dup.preview.skipped.map((x) => [x.cardNumber, x.reason]));
    expect(byCard.get(a.cards[0].cardNumber)).toMatch(/UTR SAME000001 is on more than one row of this file/);
    expect(byCard.get(b.cards[0].cardNumber)).toMatch(/UTR SAME000001 is on more than one row of this file/);
    expect(byCard.get(c.cards[0].cardNumber)).toMatch(/is not a UTR — it must be at least 6 letters \/ digits/);
    // a paid with UTR1 ⇒ b with the same UTR (another file) is refused: already recorded for another card.
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows.filter((r) => card(r) === a.cards[0].cardNumber), () => ({ Status: 'PAID', UTR: 'ONLY000001', 'Paid on': paidOn() }))));
    const reused = await apply(w.gifsy, w.campaign.id, resultFile(fill(rows.filter((r) => card(r) === b.cards[0].cardNumber), () => ({ Status: 'PAID', UTR: 'only000001', 'Paid on': paidOn() }))));
    expect(reused.preview.skipped).toEqual([expect.objectContaining({ reason: expect.stringMatching(new RegExp(`UTR ONLY000001 is already recorded for another card \\(${a.cards[0].cardNumber}, paid\\)`)) })]);
    expect(reused.result.paid).toBe(0);
    // Another campaign of the SAME tenant is checked too (tenant-wide); another tenant's UTR is not.
    const other = await tenant();
    const x = await other.redeem([1_000n]);
    const ex = await svc.createExport(other.gifsy, other.campaign.id, {});
    const ok = await apply(other.gifsy, other.campaign.id, resultFile(fill(await download(other.gifsy, ex.export.id), () => ({ Status: 'PAID', UTR: 'ONLY000001', 'Paid on': paidOn() }))));
    expect(ok.result.paid).toBe(1);
    expect((await prisma.scratchCard.findUniqueOrThrow({ where: { id: x.cards[0].id } })).utr).toBe('ONLY000001');
    expect((await prisma.scratchCard.findUniqueOrThrow({ where: { id: b.cards[0].id } })).payoutStatus).toBe('EXPORTED');
  });

  itTwoConnections('Q5 dates: no refusal for a future / pre-file paid date — the preview lists per day + FY and warns', async () => {
    const w = await tenant();
    const a = await w.redeem([1_000n]);
    const b = await w.redeem([2_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    const { preview, result } = await apply(
      w.gifsy,
      w.campaign.id,
      resultFile(fill(rows, (r) => ({ Status: 'PAID', UTR: utrOf(r['Card number']), 'Paid on': r['Card number'] === a.cards[0].cardNumber ? dayCell(-20) : dayCell(3) }))),
    );
    expect(preview.skipped).toEqual([]);
    expect(preview.dates.byDay.reduce((n, d) => n + d.cards, 0)).toBe(2);
    expect(preview.dates.byFy.reduce((n, d) => n + d.amountPaise, 0)).toBe(3_000);
    expect(preview.dates.warnings.map((x) => [x.cardNumber, x.kind])).toEqual(
      [[a.cards[0].cardNumber, 'BEFORE_FILE'], [b.cards[0].cardNumber, 'FUTURE']].sort((x, y) => (rows.findIndex((r) => r['Card number'] === x[0]) - rows.findIndex((r) => r['Card number'] === y[0]))),
    );
    expect(result.paid).toBe(2);
  });

  itTwoConnections('Q8: a CREDITED message whose paid total became ₹0 (RETURNED after queuing) is never sent — FAILED with the plain reason, listed', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows, () => ({ Status: 'PAID', UTR: 'ZERO000001', 'Paid on': paidOn() }))));
    expect(await prisma.scratchMessage.count({ where: { redemptionId: a.redemption.id, kind: 'CREDITED', status: 'QUEUED' } })).toBe(1);
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows, () => ({ Status: 'RETURNED', 'Failure reason': 'account closed' }))));
    const before = waSends.length;
    await (msgs as unknown as { messenger: ScratchMessengerService }).messenger.drainQueued();
    expect(waSends.slice(before).filter((x) => x.bodyValues.includes(a.redemption.ref))).toEqual([]);
    const m = await prisma.scratchMessage.findFirstOrThrow({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } });
    expect(m).toMatchObject({ status: 'FAILED', error: 'nothing is paid any more (bank return after queuing)', sentAt: null });
    expect((await msgs.listUnsent(w.gifsy, w.campaign.id)).items).toEqual([expect.objectContaining({ messageId: m.id, kind: 'CREDITED', error: 'nothing is paid any more (bank return after queuing)' })]);
  });

  itTwoConnections('Q8: "paid after the credited message" is measured against the SENT time — a card paid while it was still queued is in its total', async () => {
    const w = await tenant();
    const b = await w.redeem([1_000n, 2_000n]);
    const e1 = await svc.createExport(w.gifsy, w.campaign.id, {});
    await apply(
      w.gifsy,
      w.campaign.id,
      resultFile(
        fill(await download(w.gifsy, e1.export.id), (r) =>
          r['Card number'] === b.cards[0].cardNumber ? { Status: 'PAID', UTR: 'QQQ00001', 'Paid on': paidOn() } : { Status: 'FAILED', 'Failure reason': 'bank down' },
        ),
      ),
    );
    // CREDITED queued (not sent yet) — the second card is paid now.
    const e2 = await svc.createExport(w.gifsy, w.campaign.id, {});
    const late = await apply(w.gifsy, w.campaign.id, resultFile(fill(await download(w.gifsy, e2.export.id), () => ({ Status: 'PAID', UTR: 'QQQ00002', 'Paid on': paidOn() }))));
    expect(late.preview.toApply[0].paidAfterCredited).toBe(false);
    expect(late.result.paidAfterCredited).toEqual([]);
    const before = waSends.length;
    await (msgs as unknown as { messenger: ScratchMessengerService }).messenger.drainQueued();
    expect(waSends.slice(before)).toContainEqual({ templateName: 'sc_credited', bodyValues: [b.redemption.ref, '₹30.00'] });
    expect((await svc.overview(w.gifsy, w.campaign.id)).paidAfterCredited).toEqual([]);
  });

  it('Q9: "ready to pay" counts exactly what a payment file takes; APPROVED cards with no amount are listed separately', async () => {
    const w = await tenant();
    const ok = await w.redeem([5_000n]);
    const noAmt = await w.redeem([3_000n]);
    // The DB CHECK scratch_cards_issued_complete already forbids an ISSUED card without an amount — lift it in this
    // throwaway DB only to prove the screen would still list such a card (belt and braces), then restore it.
    await prisma.$executeRawUnsafe('ALTER TABLE scratch_cards DROP CONSTRAINT scratch_cards_issued_complete');
    try {
      await prisma.scratchCard.update({ where: { id: noAmt.cards[0].id }, data: { amountPaise: null } });
      await checkNoAmount();
    } finally {
      await prisma.scratchCard.update({ where: { id: noAmt.cards[0].id }, data: { amountPaise: 3_000n } });
      await prisma.$executeRawUnsafe(
        `ALTER TABLE scratch_cards ADD CONSTRAINT scratch_cards_issued_complete CHECK ("status" <> 'ISSUED' OR ("redemptionId" IS NOT NULL AND "amountPaise" IS NOT NULL AND "slot" IS NOT NULL))`,
      );
    }
    async function checkNoAmount() {
    const ov = await svc.overview(w.gifsy, w.campaign.id);
    expect(ov.totals.eligible).toEqual({ cards: 1, amountPaise: 5_000 });
    expect(ov.totals.noAmount).toEqual({ cards: 1, amountPaise: 0 });
    expect(ov.clubs[0].eligible.cards).toBe(1);
    expect(ov.noAmountNote).toBe('Approved but no amount — cannot be paid: 1 card.');
    expect(ov.noAmount).toEqual([expect.objectContaining({ cardNumber: noAmt.cards[0].cardNumber, ref: noAmt.redemption.ref })]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    expect(e.export.cardCount).toBe(ov.totals.eligible.cards);
    expect((await download(w.gifsy, e.export.id)).map((r) => r['Card number'])).toEqual([ok.cards[0].cardNumber]);
    }
  });

  itTwoConnections('Q10: a failing "voided outside scratch" check is shown in the import result (not log-only)', async () => {
    const w = await tenant();
    await w.redeem([5_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const file = resultFile(fill(await download(w.gifsy, e.export.id), () => ({ Status: 'PAID', UTR: 'VOID000001', 'Paid on': paidOn() })));
    const p = await svc.importPreview(w.gifsy, w.campaign.id, file);
    const spy = jest.spyOn(svc as unknown as { flagVoidedOutside: () => Promise<number> }, 'flagVoidedOutside').mockRejectedValueOnce(new Error('db hiccup'));
    try {
      const r = await confirmAndRun(w.gifsy, w.campaign.id, file, p.fileSha256);
      expect(r.paid).toBe(1);
      expect(r.voidedOutsideError).toBe('The 194R voided-outside check could not run — db hiccup. Open Payments to re-check.');
      expect(r.tdsNotes).toContain('The 194R voided-outside check could not run — db hiccup. Open Payments to re-check.');
      expect(r.message).toMatch(/voided-outside check could not run — db hiccup/);
    } finally {
      spy.mockRestore();
    }
  });

  itTwoConnections('Q6: a failed part names its part number, every row, and the problem card with the exact reason (structured)', async () => {
    const w = await tenant();
    const reds = [await w.redeem([1_000n]), await w.redeem([2_000n])];
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const file = resultFile(fill(await download(w.gifsy, e.export.id), (r) => ({ Status: 'PAID', UTR: utrOf(r['Card number']), 'Paid on': paidOn() })));
    const p = await svc.importPreview(w.gifsy, w.campaign.id, file);
    const bad = reds[1].cards[0];
    const orig = hook.onPaid.bind(hook);
    hook.onPaid = async (_ctx, cards) => {
      if (cards.some((c) => c.cardId === bad.id)) {
        throw new ScratchPartProblemError('194R could not be recorded — simulated.', [{ cardNumber: bad.cardNumber, reason: '194R: simulated ambiguous outlet.' }], 422);
      }
      return orig(_ctx, cards);
    };
    try {
      const r = await confirmAndRun(w.gifsy, w.campaign.id, file, p.fileSha256);
      expect(r).toMatchObject({ paid: 0, partsFailed: 1, notApplied: 2 });
      const part = r.parts[0];
      expect(part).toMatchObject({ part: 1, ok: false });
      expect(part.rowNumbers).toHaveLength(2);
      const badRow = (r.skipped as { cardNumber: string; rowNumber: number }[]).find((x) => x.cardNumber === bad.cardNumber)!.rowNumber;
      expect(part.problems).toEqual([{ rowNumber: badRow, cardNumber: bad.cardNumber, reason: '194R: simulated ambiguous outlet.' }]);
      const rows = r.skipped as { cardNumber: string; code?: string; part?: number; problemCard?: boolean; reason: string }[];
      expect(rows.find((x) => x.cardNumber === bad.cardNumber)).toMatchObject({ code: 'PART_FAILED', part: 1, problemCard: true, reason: expect.stringMatching(/THIS card stopped part 1 of 1: 194R: simulated ambiguous outlet\./) });
      expect(rows.find((x) => x.cardNumber === reds[0].cards[0].cardNumber)).toMatchObject({
        code: 'PART_FAILED',
        part: 1,
        problemCard: false,
        reason: expect.stringMatching(new RegExp(`because of ${bad.cardNumber} \\(row ${badRow}\\): 194R: simulated ambiguous outlet\\. This row itself is fine`)),
      });
    } finally {
      hook.onPaid = orig;
    }
  });

  itTwoConnections('tenant isolation: an assumed Gifsy admin of ANOTHER brand can’t see or touch this campaign, file, outlet or message', async () => {
    const a = await tenant();
    const b = await tenant();
    const x = await a.redeem([5_000n]);
    const e = await svc.createExport(a.gifsy, a.campaign.id, {});
    await expect(svc.overview(b.gifsy, a.campaign.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.createExport(b.gifsy, a.campaign.id, {})).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.exportXlsx(b.gifsy, e.export.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.correctUpi(b.gifsy, a.campaign.id, x.outlet.id, { newUpiId: 'z9@upi', reason: 'cross tenant try' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.outletLookup(b.gifsy, a.campaign.id, x.outlet.outletCode)).rejects.toBeInstanceOf(NotFoundException);
    // A's file uploaded into B's own campaign: every row "not a card of this campaign", nothing changes.
    const rows = await download(a.gifsy, e.export.id);
    await b.redeem([1_000n]);
    const { result } = await apply(b.gifsy, b.campaign.id, resultFile(fill(rows, () => ({ Status: 'PAID', UTR: 'XTXTXT', 'Paid on': paidOn() }))));
    expect(result.paid).toBe(0);
    expect(result.skipped).toEqual([expect.objectContaining({ kind: 'REFUSED', reason: expect.stringMatching(/not a card of this campaign/) })]);
    expect((await prisma.scratchCard.findUniqueOrThrow({ where: { id: x.cards[0].id } })).payoutStatus).toBe('EXPORTED');
    const m = await prisma.scratchMessage.create({
      data: { clientId: a.t, campaignId: a.campaign.id, redemptionId: x.redemption.id, kind: 'CREDITED', channel: 'WHATSAPP', phoneMasked: 'x', phoneHash: 'y', status: 'FAILED' },
    });
    await expect(msgs.sendNow(b.gifsy, a.campaign.id, m.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(msgs.sendNow(b.gifsy, b.campaign.id, m.id)).rejects.toBeInstanceOf(NotFoundException);
  });

  // ── Background apply (owner 2026-12-03): the REAL Downloads engine, EXPORTS_RUNNER=inline ─────────────────────────

  itTwoConnections('background: confirm = 202 body → the inline worker applies in parts → progress DONE → result workbook (Summary / Applied / Not applied)', async () => {
    const w = await tenant();
    const r1 = await w.redeem([1_000n]);
    const r2 = await w.redeem([2_000n]);
    const r3 = await w.redeem([3_000n]);
    const r4 = await w.redeem([4_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    const st = (n: string) => ({ [r1.cards[0].cardNumber]: 'PAID', [r2.cards[0].cardNumber]: 'PAID', [r3.cards[0].cardNumber]: 'FAILED', [r4.cards[0].cardNumber]: '' })[n];
    const file = resultFile(
      fill(rows, (r) => ({ Status: st(String(r['Card number'])), UTR: st(String(r['Card number'])) === 'PAID' ? utrOf(r['Card number']) : '', 'Paid on': paidOn(), 'Failure reason': 'acct closed' })),
    );
    const p = await svc.importPreview(w.gifsy, w.campaign.id, file);
    svc.importPartSize = 1;
    try {
      const q = await svc.importConfirm(w.gifsy, w.campaign.id, file, p.fileSha256);
      expect(q).toMatchObject({ background: true, importId: expect.any(String), exportRequestId: expect.any(String), message: expect.stringMatching(/Applying in the background/) });
      await bg.idle();
      const pr = await svc.importProgress(w.gifsy, w.campaign.id, q.importId);
      expect(pr).toMatchObject({ exportRequestId: q.exportRequestId, status: 'READY', state: 'DONE', finished: true, partsTotal: 3, partsDone: 3, partsFailed: 0, applied: 3, error: null });
      expect(pr.result).toMatchObject({ paid: 2, failed: 1, noStatus: 1, creditedQueued: 2 });
      expect(pr.result).not.toHaveProperty('skipped');
      const er = await prisma.exportRequest.findUniqueOrThrow({ where: { id: q.exportRequestId } });
      expect(er).toMatchObject({ kind: 'scratch-payout-apply', requestedById: w.gifsy.sub, clientId: w.t, status: 'READY' });
      const wb = (await bg.workbook(q.exportRequestId))!;
      expect(Object.keys(wb)).toEqual(['Summary', 'Applied', 'Not applied']);
      expect(wb.Applied.map((x) => x.Result).sort()).toEqual(['Failed', 'Paid', 'Paid']);
      expect(wb['Not applied']).toEqual([expect.objectContaining({ 'Card number': r4.cards[0].cardNumber, Result: 'No status (left as it is)' })]);
      expect(wb.Summary).toEqual(expect.arrayContaining([expect.objectContaining({ Item: 'Parts saved', Value: 3 }), expect.objectContaining({ Item: 'Cards paid (incl. corrections)', Value: 2 })]));
      expect((await svc.overview(w.gifsy, w.campaign.id)).activeImport).toBeNull();
      expect(await prisma.scratchCard.count({ where: { campaignId: w.campaign.id, payoutStatus: 'PAID' } })).toBe(2);
    } finally {
      svc.importPartSize = 500;
    }
  });

  itTwoConnections('background: the generic exports path can never start an apply — forged params, a used ticket, another admin, an expired ticket ⇒ refused, nothing applied', async () => {
    const w = await tenant();
    await w.redeem([1_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    const file = resultFile(fill(rows, (r) => ({ Status: 'PAID', UTR: utrOf(r['Card number']), 'Paid on': paidOn() })));
    const p = await svc.importPreview(w.gifsy, w.campaign.id, file);
    // An apply never confirmed: forged ticket id.
    const forged = await bg.exportsSvc.request(w.gifsy, 'scratch-payout-apply', { campaignId: w.campaign.id, importId: 'nope', fileSha256: p.fileSha256, ticketId: 'forged1' });
    await bg.idle();
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: forged.exportRequestId } })).toMatchObject({
      status: 'FAILED',
      error: 'A payment result file can only be applied from the Payments page of the campaign (upload, preview, then Apply).',
    });
    expect(await prisma.scratchCard.count({ where: { campaignId: w.campaign.id, payoutStatus: 'PAID' } })).toBe(0);
    // A real apply, then its ticket re-used through the generic path ⇒ refused (single-use, bound to the first request).
    const q = await svc.importConfirm(w.gifsy, w.campaign.id, file, p.fileSha256);
    await bg.idle();
    const used = (await prisma.exportRequest.findUniqueOrThrow({ where: { id: q.exportRequestId } })).params as Record<string, unknown>;
    const reuse = await bg.exportsSvc.request(w.gifsy, 'scratch-payout-apply', { ...used, requestOrigin: undefined });
    await bg.idle();
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: reuse.exportRequestId } })).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/already started/) });
    // Another Gifsy admin of the same brand with the same ticket ⇒ refused.
    const otherId = `u_g2_${rid()}`;
    await prisma.user.create({ data: { id: otherId, clientId: w.t, phone: `6${rid()}`, name: 'Other', role: 'GIFSY_ADMIN', status: 'ACTIVE' } });
    const other = { ...w.gifsy, sub: otherId } as JwtPayload;
    const theirs = await bg.exportsSvc.request(other, 'scratch-payout-apply', { ...used, requestOrigin: undefined });
    await bg.idle();
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: theirs.exportRequestId } })).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/only be applied from the Payments page/) });
    // An unused ticket past its one-hour start window ⇒ refused.
    const stale = await prisma.auditLog.create({
      data: {
        actorId: w.gifsy.sub, action: 'IMPORT', entityType: 'ScratchPayoutImport', entityId: q.importId, newValues: { state: 'QUEUED' },
        metadata: { clientId: w.t, campaignId: w.campaign.id, fileSha256: p.fileSha256, background: 'scratch-payout-apply', ticketExpiresAt: new Date(Date.now() - 60_000).toISOString(), exportRequestId: null },
      },
    });
    const late = await bg.exportsSvc.request(w.gifsy, 'scratch-payout-apply', { campaignId: w.campaign.id, importId: q.importId, fileSha256: p.fileSha256, ticketId: stale.id });
    await bg.idle();
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: late.exportRequestId } })).toMatchObject({ status: 'FAILED', error: 'This apply did not start within 60 minutes of confirming — nothing was applied. Upload the file again.' });
    // Exactly the one legitimate apply happened.
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchCard', metadata: { path: ['campaignId'], equals: w.campaign.id } } })).toBe(1);
  });

  itTwoConnections('background: while an apply is queued the page re-attaches (overview.activeImport + progress QUEUED) and a 2nd Apply is a plain 409', async () => {
    const w = await tenant();
    await w.redeem([1_000n]);
    await w.redeem([2_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    const f1 = resultFile(fill(rows.slice(0, 1), (r) => ({ Status: 'PAID', UTR: utrOf(r['Card number']), 'Paid on': paidOn() })));
    const f2 = resultFile(fill(rows.slice(1), (r) => ({ Status: 'PAID', UTR: utrOf(r['Card number']), 'Paid on': paidOn() })));
    const [p1, p2] = [await svc.importPreview(w.gifsy, w.campaign.id, f1), await svc.importPreview(w.gifsy, w.campaign.id, f2)];
    const kick = jest.spyOn(bg.runner, 'kick').mockResolvedValue('inline'); // queued, the worker not started yet
    let q: Awaited<ReturnType<typeof svc.importConfirm>>;
    try {
      q = await svc.importConfirm(w.gifsy, w.campaign.id, f1, p1.fileSha256);
      const pr = await svc.importProgress(w.gifsy, w.campaign.id, q.importId);
      expect(pr).toMatchObject({ status: 'QUEUED', state: 'QUEUED', finished: false, partsTotal: null });
      expect((await svc.overview(w.gifsy, w.campaign.id)).activeImport).toMatchObject({ importId: q.importId, exportRequestId: q.exportRequestId, fileName: f1.originalname });
      await expect(svc.importConfirm(w.gifsy, w.campaign.id, f2, p2.fileSha256)).rejects.toThrow(/already running for this campaign/);
      await expect(svc.importConfirm(w.gifsy, w.campaign.id, f2, p2.fileSha256)).rejects.toBeInstanceOf(ConflictException);
    } finally {
      kick.mockRestore();
    }
    await bg.runner.kick();
    await bg.idle();
    expect(await svc.importProgress(w.gifsy, w.campaign.id, q!.importId)).toMatchObject({ state: 'DONE', finished: true });
    expect((await svc.overview(w.gifsy, w.campaign.id)).activeImport).toBeNull();
    expect((await bg.confirmAndRun(w.gifsy, w.campaign.id, f2, p2.fileSha256)).paid).toBe(1);
  });

  itTwoConnections('background: the claim taken over between parts ⇒ the run stops cleanly (rest listed, STOPPED); the same file again applies only the rest', async () => {
    const w = await tenant();
    const reds = [await w.redeem([1_000n]), await w.redeem([2_000n]), await w.redeem([3_000n])];
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const file = resultFile(fill(await download(w.gifsy, e.export.id), (r) => ({ Status: 'PAID', UTR: utrOf(r['Card number']), 'Paid on': paidOn() })));
    const p = await svc.importPreview(w.gifsy, w.campaign.id, file);
    const orig = hook.onPaid.bind(hook);
    let taken = false;
    hook.onPaid = async (ctx, cards) => {
      if (!taken && ctx.part.index === 1) {
        taken = true; // another worker reclaimed the request while part 1 was saving
        await prisma.exportRequest.updateMany({ where: { kind: 'scratch-payout-apply', status: 'RUNNING', clientId: w.t }, data: { claimToken: 'someone-else' } });
      }
      return orig(ctx, cards);
    };
    svc.importPartSize = 1;
    let q: Awaited<ReturnType<typeof svc.importConfirm>>;
    try {
      q = await svc.importConfirm(w.gifsy, w.campaign.id, file, p.fileSha256);
      await bg.idle();
    } finally {
      hook.onPaid = orig;
      svc.importPartSize = 500;
    }
    const pr = await svc.importProgress(w.gifsy, w.campaign.id, q!.importId);
    expect(pr).toMatchObject({ state: 'STOPPED', partsTotal: 3, partsDone: 1, applied: 1 });
    expect(String((pr.result as { partsNote: string }).partsNote)).toMatch(/stopped after 1 part of 3 — the rest was NOT applied/);
    const run = bg.runs.get(q!.exportRequestId)!;
    expect(run.notApplied.filter((x) => /stopped before part 2/.test(x.reason))).toHaveLength(2);
    expect(await prisma.scratchCard.count({ where: { campaignId: w.campaign.id, payoutStatus: 'PAID' } })).toBe(1);
    // The superseded run never marks the request (the new claim owns it); simulate that worker finishing.
    await prisma.exportRequest.update({ where: { id: q!.exportRequestId }, data: { status: 'FAILED', claimToken: null } });
    const again = await bg.confirmAndRun(w.gifsy, w.campaign.id, file, p.fileSha256);
    expect(again).toMatchObject({ paid: 2, alreadyDone: 1, alreadyImported: true });
    expect(await prisma.scratchCard.count({ where: { campaignId: w.campaign.id, payoutStatus: 'PAID' } })).toBe(3);
    expect(reds).toHaveLength(3);
  });

  // ── Audit 2026-12-03 (A–K): ticket window, rebuild / resume, honest states, stops, role at run time ─────────────────

  /** One campaign, `n` single-card redemptions in one payment file; returns its rows + a PAID result file. */
  async function paidFileOf(n: number) {
    const w = await tenant();
    const reds: Awaited<ReturnType<typeof w.redeem>>[] = [];
    for (let i = 0; i < n; i++) reds.push(await w.redeem([BigInt(1_000 * (i + 1))]));
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    const file = resultFile(fill(rows, (r) => ({ Status: 'PAID', UTR: utrOf(r['Card number']), 'Paid on': paidOn() })));
    const p = await svc.importPreview(w.gifsy, w.campaign.id, file);
    return { w, reds, rows, file, p, e };
  }
  const ticketOf = async (exportRequestId: string) =>
    prisma.auditLog.findFirstOrThrow({ where: { entityType: 'ScratchPayoutImport', action: 'IMPORT', metadata: { path: ['exportRequestId'], equals: exportRequestId } } });
  const nv = (t: { newValues: unknown }) => (t.newValues ?? {}) as Record<string, unknown>;
  const paidCount = (campaignId: string) => prisma.scratchCard.count({ where: { campaignId, payoutStatus: 'PAID' } });

  itTwoConnections('A: a first start > 60 min after the confirm is refused (NOT_STARTED, nothing applied) — a superseding FAILED file can never be turned PAID; a QUEUED apply blocks a 2nd confirm for the whole window; a NOT_STARTED ticket is never bindable', async () => {
    const { w, reds, rows, file, p } = await paidFileOf(1);
    const card = reds[0].cards[0];
    const kick = jest.spyOn(bg.runner, 'kick').mockResolvedValue('inline'); // queued — the worker does not start yet
    let qA: Awaited<ReturnType<typeof svc.importConfirm>>;
    const fB = resultFile(fill(rows, () => ({ Status: 'FAILED', 'Failure reason': 'account closed' })));
    const pB = await svc.importPreview(w.gifsy, w.campaign.id, fB);
    try {
      qA = await svc.importConfirm(w.gifsy, w.campaign.id, file, p.fileSha256);
      // Queued 20 minutes ago (past the engine's 15-min "stuck" age) but its ticket is still startable ⇒ still running.
      await prisma.exportRequest.update({ where: { id: qA.exportRequestId }, data: { createdAt: new Date(Date.now() - 20 * 60_000) } });
      expect((await svc.overview(w.gifsy, w.campaign.id)).activeImport).toMatchObject({ exportRequestId: qA.exportRequestId });
      await expect(svc.importConfirm(w.gifsy, w.campaign.id, fB, pB.fileSha256)).rejects.toThrow(/already running for this campaign/);
      // The worker was down for over an hour: the ticket window passed.
      const t = await ticketOf(qA.exportRequestId);
      await prisma.$executeRaw`UPDATE audit_logs SET metadata = jsonb_set(metadata::jsonb, '{ticketExpiresAt}', to_jsonb(${new Date(Date.now() - 60_000).toISOString()}::text)) WHERE id = ${t.id}`;
      const pr = await svc.importProgress(w.gifsy, w.campaign.id, qA.importId);
      expect(pr).toMatchObject({ state: 'QUEUED', issue: 'DID_NOT_START', finished: true, error: expect.stringMatching(/did not start within 60 minutes/) });
      const ov = await svc.overview(w.gifsy, w.campaign.id);
      expect(ov.activeImport).toBeNull();
      expect(ov.applyIssue).toMatchObject({ kind: 'DID_NOT_START', importId: qA.importId });
      // Meanwhile a NEWER file says the card FAILED — it is confirmed (A no longer blocks) and queued behind A.
      await svc.importConfirm(w.gifsy, w.campaign.id, fB, pB.fileSha256);
    } finally {
      kick.mockRestore();
    }
    await bg.runner.kick();
    await bg.idle();
    // A ran first (older) and was refused — nothing applied; B applied FAILED; the card is NOT paid.
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: qA!.exportRequestId } })).toMatchObject({
      status: 'FAILED',
      error: 'This apply did not start within 60 minutes of confirming — nothing was applied. Upload the file again.',
    });
    expect(nv(await ticketOf(qA!.exportRequestId))).toMatchObject({ state: 'NOT_STARTED' });
    expect(await prisma.scratchCard.findUniqueOrThrow({ where: { id: card.id } })).toMatchObject({ payoutStatus: 'FAILED', utr: null });
    expect(hook.paid.filter((x) => x.cardId === card.id)).toEqual([]);
    expect(await prisma.scratchMessage.count({ where: { redemptionId: reds[0].redemption.id, kind: 'CREDITED' } })).toBe(0);
    expect(await svc.importProgress(w.gifsy, w.campaign.id, qA!.importId)).toMatchObject({ state: 'NOT_STARTED', finished: true, partsTotal: null, applied: 0 });
    // The NOT_STARTED ticket can never be bound later through the generic exports path.
    const params = (await prisma.exportRequest.findUniqueOrThrow({ where: { id: qA!.exportRequestId } })).params as Record<string, unknown>;
    const again = await bg.exportsSvc.request(w.gifsy, 'scratch-payout-apply', { ...params, requestOrigin: undefined });
    await bg.idle();
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: again.exportRequestId } })).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/already started/) });
    // …nor an unbound NOT_STARTED ticket still inside its window.
    const t2 = await prisma.auditLog.create({
      data: {
        actorId: w.gifsy.sub, action: 'IMPORT', entityType: 'ScratchPayoutImport', entityId: qA!.importId, newValues: { state: 'NOT_STARTED' },
        metadata: { clientId: w.t, campaignId: w.campaign.id, fileSha256: p.fileSha256, background: 'scratch-payout-apply', ticketExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), exportRequestId: null },
      },
    });
    const late = await bg.exportsSvc.request(w.gifsy, 'scratch-payout-apply', { campaignId: w.campaign.id, importId: qA!.importId, fileSha256: p.fileSha256, ticketId: t2.id });
    await bg.idle();
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: late.exportRequestId } })).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/already started/) });
    expect(await paidCount(w.campaign.id)).toBe(0);
  });

  itTwoConnections('B: a retry after the apply finished (DONE) never re-applies — it rebuilds the same report from what this confirm applied', async () => {
    const { w, file, p } = await paidFileOf(3);
    svc.importPartSize = 2;
    let first: Awaited<ReturnType<typeof confirmAndRun>>;
    try {
      first = await confirmAndRun(w.gifsy, w.campaign.id, file, p.fileSha256);
    } finally {
      svc.importPartSize = 500;
    }
    expect(first).toMatchObject({ paid: 3, partsTotal: 2 });
    const wb1 = (await bg.workbook(first.exportRequestId))!;
    const audits = await prisma.auditLog.count({ where: { entityType: 'ScratchCard', metadata: { path: ['campaignId'], equals: w.campaign.id } } });
    const hookCalls = hook.paid.length;
    // The worker was stopped after the money work but before the report was kept ⇒ the request is retried.
    await prisma.exportRequest.update({ where: { id: first.exportRequestId }, data: { status: 'QUEUED', claimToken: null, storagePath: null } });
    await bg.runner.kick();
    await bg.idle();
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: first.exportRequestId } })).toMatchObject({ status: 'READY' });
    const wb2 = (await bg.workbook(first.exportRequestId))!;
    expect(wb2.Applied).toEqual(wb1.Applied);
    expect(wb2['Not applied']).toEqual(wb1['Not applied']);
    expect(wb2.Summary.find((x) => x.Item === 'Cards paid (incl. corrections)')).toMatchObject({ Value: 3 });
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchCard', metadata: { path: ['campaignId'], equals: w.campaign.id } } })).toBe(audits);
    expect(hook.paid.length).toBe(hookCalls);
    expect(await svc.importProgress(w.gifsy, w.campaign.id, first.importId)).toMatchObject({ state: 'DONE', applied: 3, error: null, result: expect.objectContaining({ paid: 3 }) });
  });

  itTwoConnections('F + B: a shutdown between parts ends STOPPED cleanly; a crashed run (ticket RUNNING) RESUMES — rows it applied before count as "applied by this confirm", never "already done"', async () => {
    const { w, file, p } = await paidFileOf(3);
    const orig = hook.onPaid.bind(hook);
    let stopAtPart1 = true;
    // The 194R hook reports what each part recorded (re-check item 3: the resumed report must count every part).
    hook.onPaid = async (ctx, cards) => {
      if (stopAtPart1 && ctx.part.index === 1) setScratchApplyStopForTests(true); // SIGTERM arrives while part 1 is saving
      await orig(ctx, cards);
      return { recorded: { cards: cards.length, paise: cards.reduce((s, c) => s + c.amountPaise, 0n) }, notes: cards.map((c) => `194R note ${c.cardNumber}`) };
    };
    svc.importPartSize = 1;
    let q: Awaited<ReturnType<typeof svc.importConfirm>>;
    try {
      try {
        q = await svc.importConfirm(w.gifsy, w.campaign.id, file, p.fileSha256);
        await bg.idle();
      } finally {
        stopAtPart1 = false;
        setScratchApplyStopForTests(false);
      }
      const pr = await svc.importProgress(w.gifsy, w.campaign.id, q!.importId);
      expect(pr).toMatchObject({ state: 'STOPPED', partsTotal: 3, partsDone: 1, applied: 1 });
      expect(bg.runs.get(q!.exportRequestId)!.notApplied.filter((x) => /stopped before part 2 \(the background worker is shutting down\)/.test(x.reason))).toHaveLength(2);
      expect(await paidCount(w.campaign.id)).toBe(1);

      // Simulate a crash right after part 1 COMMITTED but before its progress was written: the ticket still says RUNNING
      // with no parts / aggregates recorded (re-check items 3 + 4), and the request is retried.
      const t = await ticketOf(q!.exportRequestId);
      await prisma.$executeRaw`UPDATE audit_logs SET "newValues" = ("newValues"::jsonb - 'result' - 'notAppliedRows' - 'notAppliedTotal' - 'notAppliedTruncated' - 'finishedAt' - 'parts' - 'agg') || '{"state":"RUNNING","partsDone":0,"applied":0}'::jsonb WHERE id = ${t.id}`;
      await prisma.exportRequest.update({ where: { id: q!.exportRequestId }, data: { status: 'QUEUED', claimToken: null, storagePath: null } });
      await bg.runner.kick();
      await bg.idle();
    } finally {
      hook.onPaid = orig;
      svc.importPartSize = 500;
    }
    expect(await paidCount(w.campaign.id)).toBe(3);
    const body = bg.runs.get(q!.exportRequestId)!.body;
    expect(body).toMatchObject({ paid: 3, alreadyDone: 0, stopped: false, partsTotal: 3, partsFailed: 0 });
    // Item 3: CREDITED + 194R counted from the per-part audit rows (part 1's progress was lost in the crash).
    expect(body.creditedQueued).toBe(3);
    expect(body.tdsNotes[0]).toBe(recordedResultText(3, 6_000n));
    expect(body.tdsNotes.filter((x) => /^194R note /.test(x))).toHaveLength(3);
    // Item 4: part numbers continue after the parts already saved — never a repeated "part 1".
    expect(body.parts.map((x) => x.part)).toEqual([1, 2, 3]);
    expect(await svc.importProgress(w.gifsy, w.campaign.id, q!.importId)).toMatchObject({ state: 'DONE', partsTotal: 3, partsDone: 3, applied: 3 });
    const wb = (await bg.workbook(q!.exportRequestId))!;
    expect(wb.Applied).toHaveLength(3);
    expect(wb['Not applied']).toEqual([]);
    // One card audit row per card — nothing applied twice.
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchCard', metadata: { path: ['campaignId'], equals: w.campaign.id } } })).toBe(3);
  });

  itTwoConnections('C: a takeover that finds the import lock still held ends with "another run is still applying" — never "nothing was applied"', async () => {
    const { w, file, p } = await paidFileOf(1);
    const kick = jest.spyOn(bg.runner, 'kick').mockResolvedValue('inline');
    let q: Awaited<ReturnType<typeof svc.importConfirm>>;
    try {
      q = await svc.importConfirm(w.gifsy, w.campaign.id, file, p.fileSha256);
    } finally {
      kick.mockRestore();
    }
    // An earlier claim of THIS request already applied part 1 of 2 and still holds the campaign's import lock.
    const t = await ticketOf(q!.exportRequestId);
    await prisma.$executeRaw`UPDATE audit_logs SET "newValues" = "newValues"::jsonb || '{"state":"RUNNING","partsTotal":2,"partsDone":1,"applied":1}'::jsonb WHERE id = ${t.id}`;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('scratch_payout_import'), hashtext(${w.campaign.id}))`;
        locked();
        await gate;
      },
      { timeout: 60_000 },
    );
    await isLocked;
    try {
      await bg.runner.kick();
      await bg.idle();
    } finally {
      release();
      await holder;
    }
    const er = await prisma.exportRequest.findUniqueOrThrow({ where: { id: q!.exportRequestId } });
    expect(er).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/Another run of this apply is still applying/) });
    expect(er.error).not.toMatch(/nothing/i);
    expect(nv(await ticketOf(q!.exportRequestId))).toMatchObject({ state: 'RUNNING' }); // left to the run holding the lock
    const pr = await svc.importProgress(w.gifsy, w.campaign.id, q!.importId);
    expect(pr).toMatchObject({ partsTotal: 2, partsDone: 1, applied: 1, issue: 'INTERRUPTED', finished: true });
    expect(pr.error).toMatch(/1 cards applied — they stay applied/);
    expect(pr.error).not.toMatch(/nothing/i);
  });

  itTwoConnections('C: an error after saved parts ends STOPPED (never NOT_STARTED) with a reason that keeps the saved parts', async () => {
    const { w, file, p } = await paidFileOf(2);
    const boom = jest.spyOn(svc as unknown as { resultBody: () => never }, 'resultBody').mockImplementationOnce(() => {
      throw new Error('simulated crash after the parts');
    });
    svc.importPartSize = 1;
    let q: Awaited<ReturnType<typeof svc.importConfirm>>;
    try {
      q = await svc.importConfirm(w.gifsy, w.campaign.id, file, p.fileSha256);
      await bg.idle();
    } finally {
      boom.mockRestore();
      svc.importPartSize = 500;
    }
    expect(await paidCount(w.campaign.id)).toBe(2);
    expect(nv(await ticketOf(q!.exportRequestId))).toMatchObject({ state: 'STOPPED' });
    const pr = await svc.importProgress(w.gifsy, w.campaign.id, q!.importId);
    expect(pr).toMatchObject({ state: 'STOPPED', finished: true, partsTotal: 2, partsDone: 2, applied: 2 });
    expect(pr.error).toMatch(/stopped part-way .*2 cards already applied stay applied/);
    expect(pr.error).not.toMatch(/nothing/i);
  });

  itTwoConnections('K: a requester who is no longer an active Gifsy admin when the run starts is refused — nothing applied', async () => {
    const { w, file, p } = await paidFileOf(1);
    const kick = jest.spyOn(bg.runner, 'kick').mockResolvedValue('inline');
    let q: Awaited<ReturnType<typeof svc.importConfirm>>;
    try {
      q = await svc.importConfirm(w.gifsy, w.campaign.id, file, p.fileSha256);
    } finally {
      kick.mockRestore();
    }
    await prisma.user.update({ where: { id: w.gifsy.sub }, data: { status: 'INACTIVE' } });
    try {
      await bg.runner.kick();
      await bg.idle();
    } finally {
      await prisma.user.update({ where: { id: w.gifsy.sub }, data: { status: 'ACTIVE' } });
    }
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: q!.exportRequestId } })).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/no longer an active Gifsy admin/) });
    expect(nv(await ticketOf(q!.exportRequestId))).toMatchObject({ state: 'NOT_STARTED' });
    expect(await paidCount(w.campaign.id)).toBe(0);
  });

  itTwoConnections('E: the time budget nearly used ⇒ the run stops cleanly BETWEEN parts (STOPPED, rest listed); the same file again applies the rest', async () => {
    const { w, file, p } = await paidFileOf(3);
    svc.importPartSize = 1;
    const orig = hook.onPaid.bind(hook);
    hook.onPaid = async (ctx, cards) => {
      if (ctx.part.index === 1) svc.runStopReserveMs = 24 * 60 * 60_000; // the budget runs low while part 1 is saving
      return orig(ctx, cards);
    };
    let q: Awaited<ReturnType<typeof svc.importConfirm>>;
    try {
      q = await svc.importConfirm(w.gifsy, w.campaign.id, file, p.fileSha256);
      await bg.idle();
    } finally {
      hook.onPaid = orig;
      svc.importPartSize = 500;
      svc.runBudgetMs = 55 * 60_000;
      svc.runStopReserveMs = 3 * 60_000;
    }
    expect(await svc.importProgress(w.gifsy, w.campaign.id, q!.importId)).toMatchObject({ state: 'STOPPED', partsDone: 1, partsTotal: 3, applied: 1 });
    expect(bg.runs.get(q!.exportRequestId)!.notApplied.filter((x) => /time limit was near/.test(x.reason))).toHaveLength(2);
    expect(await paidCount(w.campaign.id)).toBe(1);
    expect(await confirmAndRun(w.gifsy, w.campaign.id, file, p.fileSha256)).toMatchObject({ paid: 2, alreadyDone: 1 });
    expect(await paidCount(w.campaign.id)).toBe(3);
  });

  // ── Re-check 2026-12-03 (items 1–5): crashed-run resume vs a newer file, stops before part 1, honest rebuilds ──────

  /** Crash simulation: the ticket is RUNNING (no final write, progress lost) and its request RUNNING with a stale heartbeat. */
  const crash = async (exportRequestId: string, startedMinutesAgo: number) => {
    const t = await ticketOf(exportRequestId);
    const startedAt = new Date(Date.now() - startedMinutesAgo * 60_000).toISOString();
    await prisma.$executeRaw`UPDATE audit_logs SET "newValues" = ("newValues"::jsonb - 'result' - 'notAppliedRows' - 'notAppliedTotal' - 'notAppliedTruncated' - 'finishedAt' - 'error' - 'parts' - 'agg')
      || jsonb_build_object('state', 'RUNNING', 'partsDone', 0, 'applied', 0, 'startedAt', ${startedAt}::text) WHERE id = ${t.id}`;
    await prisma.exportRequest.update({
      where: { id: exportRequestId },
      data: { status: 'RUNNING', claimToken: 'crashed-worker', heartbeatAt: new Date(Date.now() - 10 * 60_000), storagePath: null },
    });
    return t;
  };
  /** Apply `file` stopping (SIGTERM) after part 1 — one row applied, the rest left. */
  const applyPart1Only = async (u: JwtPayload, campaignId: string, file: Express.Multer.File, sha: string) => {
    const orig = hook.onPaid.bind(hook);
    hook.onPaid = async (ctx, cards) => {
      if (ctx.part.index === 1) setScratchApplyStopForTests(true);
      return orig(ctx, cards);
    };
    svc.importPartSize = 1;
    try {
      const q = await svc.importConfirm(u, campaignId, file, sha);
      await bg.idle();
      return q;
    } finally {
      hook.onPaid = orig;
      setScratchApplyStopForTests(false);
      svc.importPartSize = 500;
    }
  };

  itTwoConnections('re-check 1 + 5: a crashed run never resumes on top of a NEWER file — a newer confirm is refused while it may still resume; after the 60-min window the newer file applies and the old request, reclaimed later, ends STOPPED with nothing more applied', async () => {
    const w = await tenant();
    const reds = [await w.redeem([1_000n]), await w.redeem([2_000n]), await w.redeem([3_000n]), await w.redeem([4_000n])];
    const [c1, c2, c3, c4] = reds.map((r) => r.cards[0]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    // File A: two PAID rows, one with no status, one with a UTR that is refused (Q4: too short).
    const fA = resultFile(
      fill(rows, (r) => {
        const n = String(r['Card number']);
        if (n === c3.cardNumber) return { Status: '' };
        if (n === c4.cardNumber) return { Status: 'PAID', UTR: 'AB', 'Paid on': paidOn() };
        return { Status: 'PAID', UTR: utrOf(n), 'Paid on': paidOn() };
      }),
    );
    const pA = await svc.importPreview(w.gifsy, w.campaign.id, fA);
    const qA = await applyPart1Only(w.gifsy, w.campaign.id, fA, pA.fileSha256);
    expect(await paidCount(w.campaign.id)).toBe(1);
    const paidNow = await prisma.scratchCard.findFirstOrThrow({ where: { campaignId: w.campaign.id, payoutStatus: 'PAID' } });
    const left = paidNow.id === c1.id ? c2 : c1;
    expect([c1.id, c2.id]).toContain(paidNow.id);

    // The worker crashed after part 1 (10 minutes ago): the run may still be resumed by the Downloads engine.
    const tA = await crash(qA.exportRequestId, 10);
    // A NEWER file says every card FAILED.
    const fB = resultFile(fill(rows, () => ({ Status: 'FAILED', 'Failure reason': 'account closed' })));
    const pB = await svc.importPreview(w.gifsy, w.campaign.id, fB);
    await expect(svc.importConfirm(w.gifsy, w.campaign.id, fB, pB.fileSha256)).rejects.toThrow(/was interrupted and may still resume/);
    await expect(svc.importConfirm(w.gifsy, w.campaign.id, fB, pB.fileSha256)).rejects.toBeInstanceOf(ConflictException);
    expect((await svc.overview(w.gifsy, w.campaign.id)).activeImport).toMatchObject({ exportRequestId: qA.exportRequestId, interrupted: true });

    // The 60-minute window passed: the old run can no longer resume, so the newer file may be confirmed.
    const lateStart = new Date(Date.now() - 61 * 60_000).toISOString();
    await prisma.$executeRaw`UPDATE audit_logs SET "newValues" = "newValues"::jsonb || jsonb_build_object('startedAt', ${lateStart}::text) WHERE id = ${tA.id}`;
    expect((await svc.overview(w.gifsy, w.campaign.id)).activeImport).toBeNull();
    // The engine reclaims the OLD request only after B ran (claim order = createdAt).
    await prisma.exportRequest.update({ where: { id: qA.exportRequestId }, data: { createdAt: new Date(Date.now() + 60_000) } });
    const resB = await confirmAndRun(w.gifsy, w.campaign.id, fB, pB.fileSha256);
    expect(resB).toMatchObject({ failed: 3 });

    // The old request was reclaimed (READY: its report rebuilt) — nothing more applied; the newer file's FAILED stays.
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: qA.exportRequestId } })).toMatchObject({ status: 'READY' });
    expect(nv(await ticketOf(qA.exportRequestId))).toMatchObject({ state: 'STOPPED', error: PAYOUT_APPLY_RESUME_REFUSED_MESSAGE });
    expect(await prisma.scratchCard.findUniqueOrThrow({ where: { id: left.id } })).toMatchObject({ payoutStatus: 'FAILED', utr: null });
    expect(await prisma.scratchCard.findUniqueOrThrow({ where: { id: c3.id } })).toMatchObject({ payoutStatus: 'FAILED' });
    expect(await prisma.scratchCard.findUniqueOrThrow({ where: { id: c4.id } })).toMatchObject({ payoutStatus: 'FAILED' });
    expect(await prisma.scratchCard.findUniqueOrThrow({ where: { id: paidNow.id } })).toMatchObject({ payoutStatus: 'PAID' });
    expect(hook.paid.filter((x) => x.cardId === left.id)).toEqual([]);
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchCard', metadata: { path: ['ticketId'], equals: tA.id } } })).toBe(1);
    const runA = bg.runs.get(qA.exportRequestId)!;
    expect(runA.stopped).toBe(true);
    expect(runA.applied.map((a) => a.cardId)).toEqual([paidNow.id]);
    // Item 3: CREDITED counted from the part's audit row (the crash lost the stored aggregates).
    expect(runA.body).toMatchObject({ paid: 1, creditedQueued: 1 });
    expect(runA.body.message).toContain(PAYOUT_APPLY_RESUME_REFUSED_MESSAGE);
    // Item 5: rows labelled by what they really are — only the truly unapplied row says "stopped part-way".
    const byCard = new Map(runA.notApplied.map((x) => [x.cardNumber, x]));
    expect(byCard.get(c3.cardNumber)).toMatchObject({ kind: 'NO_STATUS' });
    expect(byCard.get(c4.cardNumber)).toMatchObject({ kind: 'REFUSED' });
    expect(byCard.get(c4.cardNumber)!.reason).not.toMatch(/stopped part-way/);
    expect(byCard.get(left.cardNumber)!.reason).toMatch(/stopped part-way/);
    expect(runA.notApplied.filter((x) => /stopped part-way/.test(x.reason))).toHaveLength(1);
    expect(runA.body).toMatchObject({ noStatus: 1, refused: 1 });
    expect(await svc.importProgress(w.gifsy, w.campaign.id, qA.importId)).toMatchObject({ state: 'STOPPED', finished: true, applied: 1, error: PAYOUT_APPLY_RESUME_REFUSED_MESSAGE });
  });

  itTwoConnections('re-check 1: a crashed run reclaimed after its 60-min window (no newer file) is not resumed either — STOPPED, nothing more applied', async () => {
    const { w, file, p } = await paidFileOf(2);
    const q = await applyPart1Only(w.gifsy, w.campaign.id, file, p.fileSha256);
    expect(await paidCount(w.campaign.id)).toBe(1);
    const t = await crash(q.exportRequestId, 61);
    expect((await svc.overview(w.gifsy, w.campaign.id)).activeImport).toBeNull();
    await bg.runner.kick();
    await bg.idle();
    expect(await paidCount(w.campaign.id)).toBe(1);
    expect(nv(await ticketOf(q.exportRequestId))).toMatchObject({ state: 'STOPPED', error: PAYOUT_APPLY_RESUME_REFUSED_MESSAGE });
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchCard', metadata: { path: ['ticketId'], equals: t.id } } })).toBe(1);
    // …and the same file uploaded again applies the rest.
    expect(await confirmAndRun(w.gifsy, w.campaign.id, file, p.fileSha256)).toMatchObject({ paid: 1, alreadyDone: 1 });
    expect(await paidCount(w.campaign.id)).toBe(2);
  });

  itTwoConnections('re-check 2: the time budget / a shutdown is checked BEFORE the first part — nothing applied, NOT_STARTED with the plain reason', async () => {
    const a = await paidFileOf(2);
    svc.runBudgetMs = 0;
    svc.runStopReserveMs = 1;
    let qa: Awaited<ReturnType<typeof svc.importConfirm>>;
    try {
      qa = await svc.importConfirm(a.w.gifsy, a.w.campaign.id, a.file, a.p.fileSha256);
      await bg.idle();
    } finally {
      svc.runBudgetMs = 55 * 60_000;
      svc.runStopReserveMs = 3 * 60_000;
    }
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: qa!.exportRequestId } })).toMatchObject({
      status: 'FAILED',
      error: expect.stringMatching(/did not start \(the background job’s time limit was near\) — nothing was applied/),
    });
    expect(nv(await ticketOf(qa!.exportRequestId))).toMatchObject({ state: 'NOT_STARTED' });
    expect(await paidCount(a.w.campaign.id)).toBe(0);
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchCard', metadata: { path: ['campaignId'], equals: a.w.campaign.id } } })).toBe(0);

    const b = await paidFileOf(1);
    setScratchApplyStopForTests(true); // the worker is shutting down as the run starts
    let qb: Awaited<ReturnType<typeof svc.importConfirm>>;
    try {
      qb = await svc.importConfirm(b.w.gifsy, b.w.campaign.id, b.file, b.p.fileSha256);
      await bg.idle();
    } finally {
      setScratchApplyStopForTests(false);
    }
    expect(await prisma.exportRequest.findUniqueOrThrow({ where: { id: qb!.exportRequestId } })).toMatchObject({
      status: 'FAILED',
      error: expect.stringMatching(/did not start \(the background worker is shutting down\) — nothing was applied/),
    });
    expect(await svc.importProgress(b.w.gifsy, b.w.campaign.id, qb!.importId)).toMatchObject({ state: 'NOT_STARTED', finished: true, applied: 0 });
    expect(await paidCount(b.w.campaign.id)).toBe(0);
  });

  itTwoConnections('I: a CREDITED message blocked at ₹0 releases the redemption’s claim — a later re-payment queues it once and it is sent with the paid total', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    const e = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows = await download(w.gifsy, e.export.id);
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows, () => ({ Status: 'PAID', UTR: 'REQ0000001', 'Paid on': paidOn() }))));
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows, () => ({ Status: 'RETURNED', 'Failure reason': 'account closed' }))));
    const messenger = (msgs as unknown as { messenger: ScratchMessengerService }).messenger;
    await messenger.drainQueued();
    expect(await prisma.scratchMessage.findFirstOrThrow({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } })).toMatchObject({ status: 'FAILED' });
    expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: a.redemption.id } })).creditedNotifiedAt).toBeNull();
    // Paid again from a new payment file ⇒ ONE new CREDITED, sent with ₹50.
    const e2 = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows2 = await download(w.gifsy, e2.export.id);
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows2, () => ({ Status: 'PAID', UTR: 'REQ0000002', 'Paid on': paidOn() }))));
    expect(await prisma.scratchMessage.count({ where: { redemptionId: a.redemption.id, kind: 'CREDITED', status: 'QUEUED' } })).toBe(1);
    const before = waSends.length;
    await messenger.drainQueued();
    const sent = waSends.slice(before).filter((x) => x.bodyValues.includes(a.redemption.ref));
    expect(sent).toEqual([expect.objectContaining({ bodyValues: [a.redemption.ref, '₹50.00'] })]);
    expect(await prisma.scratchMessage.count({ where: { redemptionId: a.redemption.id, kind: 'CREDITED' } })).toBe(2);
    expect((await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: a.redemption.id } })).creditedNotifiedAt).not.toBeNull();
  });

  itTwoConnections('UTR history: a returned UTR overwritten by a later correction can never pay the card again', async () => {
    const w = await tenant();
    const a = await w.redeem([5_000n]);
    const e1 = await svc.createExport(w.gifsy, w.campaign.id, {});
    const rows1 = await download(w.gifsy, e1.export.id);
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'PAID', UTR: 'UTRAAA111', 'Paid on': paidOn() }))));
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'RETURNED', UTR: '', 'Failure reason': 'account closed' }))));
    // Correction FAILED → PAID with a NEW UTR: the membership's UTR becomes UTRBBB222 (the returned UTRAAA111 is overwritten).
    const fix = await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'PAID', UTR: 'UTRBBB222', 'Paid on': paidOn(), 'Failure reason': '' }))));
    expect(fix.result).toMatchObject({ paid: 1, corrected: 1 });
    await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'RETURNED', UTR: '', 'Failure reason': 'returned again' }))));
    expect(await prisma.scratchPayoutExportCard.findFirstOrThrow({ where: { exportId: e1.export.id, cardId: a.cards[0].id } })).toMatchObject({ outcome: 'FAILED', utr: 'UTRBBB222' });
    // The FIRST returned UTR — known only from the card's audit history — is still refused.
    const reuse = await apply(w.gifsy, w.campaign.id, resultFile(fill(rows1, () => ({ Status: 'PAID', UTR: 'UTRAAA111', 'Paid on': paidOn(), 'Failure reason': 'x' }))));
    expect(reuse.preview.skipped).toEqual([expect.objectContaining({ kind: 'REFUSED', reason: expect.stringMatching(/UTR UTRAAA111 is the payment of card .* that the bank RETURNED/) })]);
    expect(reuse.result.paid).toBe(0);
    expect((await prisma.scratchCard.findUniqueOrThrow({ where: { id: a.cards[0].id } })).payoutStatus).toBe('FAILED');
  });

  itServer('per-client UTR lock: two campaigns of one brand applying the SAME UTR at the same time ⇒ exactly one card paid', async () => {
    const a = await tenant();
    const b = await tenant({ base: a.base });
    for (let round = 0; round < 3; round++) {
      const ca = await a.redeem([1_000n]);
      const cb = await b.redeem([2_000n]);
      const ea = await svc.createExport(a.gifsy, a.campaign.id, {});
      const eb = await svc.createExport(b.gifsy, b.campaign.id, {});
      const utr = `SAME${rid()}`.toUpperCase();
      const fa = resultFile(fill(await download(a.gifsy, ea.export.id), () => ({ Status: 'PAID', UTR: utr, 'Paid on': paidOn() })));
      const fb = resultFile(fill(await download(b.gifsy, eb.export.id), () => ({ Status: 'PAID', UTR: utr, 'Paid on': paidOn() })));
      const [pa, pb] = [await svc.importPreview(a.gifsy, a.campaign.id, fa), await svc.importPreview(b.gifsy, b.campaign.id, fb)];
      expect(pa.counts.paid + pb.counts.paid).toBe(2); // nothing paid yet ⇒ both look fine
      const kick = jest.spyOn(bg.runner, 'kick').mockResolvedValue('inline');
      try {
        await svc.importConfirm(a.gifsy, a.campaign.id, fa, pa.fileSha256);
        await svc.importConfirm(b.gifsy, b.campaign.id, fb, pb.fileSha256);
      } finally {
        kick.mockRestore();
      }
      // Two workers at once (the real processor; one claim each).
      const [r1, r2] = [await bg.processor.claimNext(), await bg.processor.claimNext()];
      await Promise.all([bg.processor.processClaimed(r1!), bg.processor.processClaimed(r2!)]);
      const paid = await prisma.scratchCard.findMany({ where: { id: { in: [ca.cards[0].id, cb.cards[0].id] }, payoutStatus: 'PAID' } });
      expect(paid).toHaveLength(1);
      const runs = [bg.runs.get(r1!.id)!, bg.runs.get(r2!.id)!];
      expect(runs.flatMap((r) => r.notApplied).filter((x) => /already recorded for another card/.test(x.reason))).toHaveLength(1);
    }
  });
});
