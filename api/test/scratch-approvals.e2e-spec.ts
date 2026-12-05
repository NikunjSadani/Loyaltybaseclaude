/**
 * WP-B1 — HO approvals × REAL Postgres (SCRATCH-CARD-MODULE-DESIGN.md §4.5 "approval vs approval", §5.2 *1b*, §6 M9).
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_ADMIN_URL=postgresql://…@localhost:<port>/postgres npx jest --config ./test/jest-e2e.json scratch-approvals --maxWorkers=1
 * Neither WRE_PG_ADMIN_URL nor WRE_PG_EMBEDDED set → skipped. The concurrency cases need the real server mode.
 *
 * Proves: the conditional decision (two concurrent approve/reject on one card ⇒ exactly one wins, one audit row);
 * two concurrent decisions on different cards of ONE redemption ⇒ exactly one APPROVED message (redemption lock);
 * APPROVED is sent after campaign close with the approved total, once, and not at all when every card is rejected;
 * tenant isolation (another brand's HO can't see, decide or import these cards); the Excel round trip (export →
 * fill Decision → preview → confirm; status/amount columns ignored; every skipped row listed; changed file refused).
 */
import { randomBytes } from 'node:crypto';
import * as XLSX from 'xlsx';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchMessengerService } from '../src/scratch/redeem/scratch-messenger.service';
import { ScratchApprovalsService } from '../src/scratch/approvals/scratch-approvals.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, serverOnly, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(300_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const itServer = serverOnly(MODE, 'a true race / storm needs parallel sessions — PGlite runs one serialised session, so it would prove nothing');
/**
 * importConfirm holds the per-campaign advisory lock in a transaction on ITS OWN connection while the parts run in
 * their own transactions on OTHER connections (ScratchApprovalsService.importConfirm → applyImport). PGlite has ONE
 * connection, so the parts wait for the lock holder forever — a deadlock of the harness, not of the product.
 */
const itTwoConnections = serverOnly(MODE, 'the import holds its lock transaction on one connection while its parts run on others');
const rid = () => randomBytes(4).toString('hex');

d(`Scratch approvals × real Postgres (B1) [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: ScratchApprovalsService;
  let waSends: { templateName: string; bodyValues: string[]; phone: string }[];

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 20 });
    prisma = db.prisma({ poolSize: 20 });
    waSends = [];
    const notifications = {
      sendTrackedWhatsappTemplate: jest.fn(async (p: { templateName: string; bodyValues: string[]; phone: string }) => {
        waSends.push({ templateName: p.templateName, bodyValues: p.bodyValues, phone: p.phone });
        return { receiptId: null, requestId: `wa-${rid()}`, error: null };
      }),
    };
    const msg91 = { isWhatsappConfigured: () => true };
    const ps = prisma as unknown as PrismaService;
    svc = new ScratchApprovalsService(ps, new ScratchMessengerService(ps, notifications as never, msg91 as never));
    console.log(`[B1] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  /** One tenant with a CLOSED campaign (switched off, ended yesterday — OQ-9), one club, one rep, a card factory. */
  async function tenant() {
    const t = `t${rid()}`;
    await prisma.client.create({
      data: {
        id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(),
        branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      },
    });
    const lvl = await prisma.salesHierarchyLevel.create({ data: { clientId: t, code: 'XSR', name: 'XSR', level: 1 } });
    const repUserId = `u_rep_${rid()}`;
    await prisma.user.create({ data: { id: repUserId, clientId: t, phone: `9${rid()}`, name: 'Rep', role: 'SALES_ISR', status: 'ACTIVE' } });
    const rep = await prisma.salesUser.create({ data: { clientId: t, userId: repUserId, hierarchyLevelId: lvl.id, employeeCode: 'E-1' } });
    const hoId = `u_ho_${rid()}`;
    await prisma.user.create({ data: { id: hoId, clientId: t, phone: `8${rid()}`, name: 'Head Office', role: 'CLIENT_ADMIN', status: 'ACTIVE' } });
    const ho: JwtPayload = { sub: hoId, role: 'CLIENT_ADMIN', clientId: t, phone: '', name: 'HO' };
    const campaign = await prisma.scratchCampaign.create({
      data: {
        clientId: t, code: `C${rid().slice(0, 4).toUpperCase()}`, name: 'Diwali', cardPrefix: 'PL', createdById: hoId, redemptionOn: false,
        startsAt: new Date(Date.now() - 10 * 86_400_000), endsAt: new Date(Date.now() - 86_400_000),
        settings: { whatsapp: { approved: { templateName: 'sc_approved', bodyVars: ['ref', 'totalAmount'] } } },
      },
    });
    const club = await prisma.scratchClub.create({ data: { clientId: t, campaignId: campaign.id, name: 'Gold', sortOrder: 1, minCases: 1, capPerOutlet: 6, hasCards: true } });
    const batch = await prisma.scratchStockBatch.create({
      data: { clientId: t, campaignId: campaign.id, source: 'FORM', lines: [], cardCount: 0, totalPaise: 0n, createdById: hoId },
    });
    let n = 0;
    let seq = 0;
    const redeem = async (amounts: bigint[], inList = true) => {
      const code = `O${rid()}`;
      const outlet = await prisma.scratchOutlet.create({
        data: { clientId: t, campaignId: campaign.id, outletCode: code, outletCodeKey: code.toUpperCase(), inList, nameSource: 'NONE' },
      });
      const r = await prisma.scratchRedemption.create({
        data: {
          clientId: t, campaignId: campaign.id, outletId: outlet.id, clubId: club.id, ref: `SC-${campaign.code}-${String(++seq).padStart(6, '0')}`,
          redeemedByUserId: repUserId, redeemedBySalesUserId: rep.id, zoneKey: 'UNZONED', outletMobile: `98765${String(seq).padStart(5, '0')}`,
          casesBefore: 0, casesAfter: 10, cardCount: amounts.length, totalAmountPaise: amounts.reduce((s, a) => s + a, 0n),
          otpCodeId: `otp-${rid()}`, idempotencyKey: `k-${rid()}`, linkTokenHash: `h-${rid()}`, linkIssuedAt: new Date(),
        },
      });
      const cards: Awaited<ReturnType<typeof prisma.scratchCard.create>>[] = [];
      for (const [i, amountPaise] of amounts.entries()) {
        cards.push(
          await prisma.scratchCard.create({
            data: {
              clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id,
              cardNumber: `PL-${t.slice(1, 5).toUpperCase()}${String(n++).padStart(4, '0')}`,
              status: 'ISSUED', redemptionId: r.id, slot: i + 1, amountPaise, zoneKey: 'UNZONED', drawnAt: new Date(), approvalStatus: 'PENDING',
            },
          }),
        );
      }
      return { redemption: r, cards, outlet };
    };
    const heldCard = () =>
      prisma.scratchCard.create({
        data: { clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id, cardNumber: `PL-H${rid().toUpperCase()}`, status: 'HELD', holderSalesUserId: rep.id },
      });
    return { t, ho, campaign, redeem, heldCard };
  }

  const approvedMsgs = (redemptionId: string) => prisma.scratchMessage.findMany({ where: { redemptionId, kind: 'APPROVED' } });

  it('M9: approve one card → waiting; reject the other → ONE "approved" WhatsApp with the approved total, even after close', async () => {
    const w = await tenant();
    const { redemption, cards } = await w.redeem([5_000n, 10_000n]);
    const a = await svc.decideOne(w.ho, cards[0].id, 'APPROVED', 'checked in SAP');
    expect(a.card.approvalStatus).toBe('APPROVED');
    expect(a.card.approvalRemark).toBe('checked in SAP');
    expect(a.card.decidedBy).toBe('Head Office');
    expect(a.message.state).toBe('WAITING');
    expect(await approvedMsgs(redemption.id)).toHaveLength(0);

    const before = waSends.length;
    const b = await svc.decideOne(w.ho, cards[1].id, 'REJECTED', 'outlet did not buy');
    expect(b.message.state).toBe('SENT');
    expect(b.message.text).toMatch(/₹50\.00 for 1 card/);
    // Receipts off (no DELIVERY_RECEIPTS_ENABLED here, as on staging) ⇒ never promise a report that won't arrive.
    if (process.env.DELIVERY_RECEIPTS_ENABLED !== 'true') {
      expect(b.message.text).toMatch(/Delivery reports are switched off, so delivery can't be confirmed here\./);
      expect(b.message.text).not.toMatch(/when the report arrives/);
    }
    const msgs = await approvedMsgs(redemption.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ status: 'SENT', channel: 'WHATSAPP', templateRef: 'sc_approved' });
    expect(waSends.slice(before)).toEqual([{ templateName: 'sc_approved', bodyValues: [redemption.ref, '₹50.00'], phone: redemption.outletMobile }]);
    const red = await prisma.scratchRedemption.findUniqueOrThrow({ where: { id: redemption.id } });
    expect(red.approvalNotifiedAt).not.toBeNull();
    const audits = await prisma.auditLog.findMany({ where: { entityType: 'ScratchCard', entityId: { in: cards.map((c) => c.id) } }, orderBy: { createdAt: 'asc' } });
    expect(audits.map((x) => x.action)).toEqual(['APPROVE', 'REJECT']);
    // Decisions are final.
    await expect(svc.decideOne(w.ho, cards[0].id, 'REJECTED', 'changed my mind')).rejects.toThrow(/already approved by Head Office/);
  });

  it('every card rejected ⇒ no outlet message; a held (not issued) card cannot be decided', async () => {
    const w = await tenant();
    const { redemption, cards } = await w.redeem([5_000n]);
    const r = await svc.decideOne(w.ho, cards[0].id, 'REJECTED', 'fake outlet');
    expect(r.message.state).toBe('NONE');
    expect(await approvedMsgs(redemption.id)).toHaveLength(0);
    const held = await w.heldCard();
    await expect(svc.decideOne(w.ho, held.id, 'APPROVED', undefined)).rejects.toThrow(/not been given to an outlet/);
  });

  itServer('two concurrent approve / reject on ONE card ⇒ exactly one wins, one audit row', async () => {
    const w = await tenant();
    for (let round = 0; round < 5; round++) {
      const { cards } = await w.redeem([7_000n]);
      const res = await Promise.allSettled([
        svc.decideOne(w.ho, cards[0].id, 'APPROVED', undefined),
        svc.decideOne(w.ho, cards[0].id, 'REJECTED', 'no'),
        svc.decideOne(w.ho, cards[0].id, 'APPROVED', 'again'),
      ]);
      const ok = res.filter((x) => x.status === 'fulfilled');
      const bad = res.filter((x): x is PromiseRejectedResult => x.status === 'rejected');
      expect(ok).toHaveLength(1);
      expect(bad).toHaveLength(2);
      for (const b of bad) expect(b.reason).toBeInstanceOf(ConflictException);
      const winner = (ok[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof svc.decideOne>>>).value.card.approvalStatus;
      const card = await prisma.scratchCard.findUniqueOrThrow({ where: { id: cards[0].id } });
      expect(card.approvalStatus).toBe(winner);
      expect(await prisma.auditLog.count({ where: { entityType: 'ScratchCard', entityId: cards[0].id } })).toBe(1);
    }
  });

  itServer('concurrent decisions on DIFFERENT cards of one redemption ⇒ exactly one "approved" message', async () => {
    const w = await tenant();
    for (let round = 0; round < 5; round++) {
      const { redemption, cards } = await w.redeem([1_000n, 2_000n, 3_000n]);
      const res = await Promise.allSettled(cards.map((c) => svc.decideOne(w.ho, c.id, 'APPROVED', undefined)));
      expect(res.every((x) => x.status === 'fulfilled')).toBe(true);
      const msgs = await approvedMsgs(redemption.id);
      expect(msgs).toHaveLength(1);
      expect(msgs[0].bodyVarsRef).toMatchObject({ approvedCards: 3, approvedTotalPaise: '6000' });
    }
  });

  it('tenant isolation: another brand’s HO can’t list, decide or import these cards', async () => {
    const a = await tenant();
    const b = await tenant();
    const { cards } = await a.redeem([5_000n]);
    await expect(svc.decideOne(b.ho, cards[0].id, 'APPROVED', undefined)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.list(b.ho, a.campaign.id, {})).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.exportXlsx(b.ho, a.campaign.id, {})).rejects.toBeInstanceOf(NotFoundException);
    // A's card numbers uploaded into B's own campaign are "not a card of this campaign".
    const file = sheetOf([['Card number', 'Redemption ref', 'Decision'], [cards[0].cardNumber, 'SC-X', 'APPROVED']]);
    const p = await svc.importPreview(b.ho, b.campaign.id, file);
    expect(p.counts.approve).toBe(0);
    expect(p.skipped[0].reason).toMatch(/not a card of this campaign/);
    // A Gifsy admin assumed into B is still pinned to B.
    const gifsy: JwtPayload = { sub: b.ho.sub, role: 'GIFSY_ADMIN', clientId: b.t, phone: '', name: 'G', assumed: true } as JwtPayload;
    await expect(svc.decideOne(gifsy, cards[0].id, 'APPROVED', undefined)).rejects.toBeInstanceOf(NotFoundException);
    expect((await prisma.scratchCard.findUniqueOrThrow({ where: { id: cards[0].id } })).approvalStatus).toBe('PENDING');
  });

  it('list: pending queue first, "not in list" flag, filters, cursor paging, summary', async () => {
    const w = await tenant();
    const r1 = await w.redeem([1_000n, 2_000n]);
    const r2 = await w.redeem([3_000n], false);
    await svc.decideOne(w.ho, r1.cards[0].id, 'APPROVED', undefined);
    const p1 = await svc.list(w.ho, w.campaign.id, { limit: 1 });
    expect(p1.total).toBe(2);
    expect(p1.items).toHaveLength(1);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await svc.list(w.ho, w.campaign.id, { limit: 1, cursor: p1.nextCursor! });
    expect([...p1.items, ...p2.items].map((i) => i.cardId).sort()).toEqual([r1.cards[1].id, r2.cards[0].id].sort());
    expect(p2.nextCursor).toBeNull();
    const notInList = await svc.list(w.ho, w.campaign.id, { inList: 'false', status: 'ALL' });
    expect(notInList.items.map((i) => [i.cardId, i.notInList])).toEqual([[r2.cards[0].id, true]]);
    expect(p1.summary).toEqual({
      pending: { cards: 2, amountPaise: 5_000 },
      approved: { cards: 1, amountPaise: 1_000 },
      rejected: { cards: 0, amountPaise: 0 },
      pendingNotInList: 1,
    });
    const approved = await svc.list(w.ho, w.campaign.id, { status: 'APPROVED' });
    expect(approved.items.map((i) => i.cardId)).toEqual([r1.cards[0].id]);
  });

  itTwoConnections('Excel round trip: export → fill Decision → preview → confirm; sheet amounts ignored; every skipped row listed', async () => {
    const w = await tenant();
    const r1 = await w.redeem([5_000n, 6_000n]);
    const r2 = await w.redeem([7_000n], false);
    const r3 = await w.redeem([8_000n]);
    await svc.decideOne(w.ho, r3.cards[0].id, 'APPROVED', undefined);

    const exp = await svc.exportXlsx(w.ho, w.campaign.id, {});
    expect(exp.rows).toBe(4);
    const wb = XLSX.read(exp.buffer, { type: 'buffer' });
    expect(wb.SheetNames).toEqual(['Approvals', 'How to fill']);
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets.Approvals);
    const byCard = new Map(rows.map((r) => [String(r['Card number']), r]));
    expect(byCard.get(r2.cards[0].cardNumber)!['Not in list']).toMatch(/^Yes/);
    expect(await prisma.auditLog.count({ where: { action: 'EXPORT', entityType: 'ScratchApprovals', entityId: w.campaign.id } })).toBe(1);

    // Fill decisions; tamper with Amount + Approval status (must be ignored) and add bad rows.
    byCard.get(r1.cards[0].cardNumber)!.Decision = 'APPROVED';
    byCard.get(r1.cards[0].cardNumber)!['Amount (₹)'] = 99999;
    byCard.get(r1.cards[1].cardNumber)!.Decision = 'REJECTED'; // no remark ⇒ refused
    byCard.get(r2.cards[0].cardNumber)!.Decision = 'rejected';
    byCard.get(r2.cards[0].cardNumber)!['Decision remark'] = 'not in our sales system';
    byCard.get(r3.cards[0].cardNumber)!.Decision = 'APPROVED'; // already approved ⇒ listed, nothing changes
    const filled = [...byCard.values(), { 'Card number': 'PL-NOPE0000', 'Redemption ref': 'SC-1', Decision: 'APPROVED' }];
    const out = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(out, XLSX.utils.json_to_sheet(filled), 'Approvals');
    const buf = XLSX.write(out, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const file = { buffer: buf, originalname: 'filled.xlsx' } as Express.Multer.File;

    const p = await svc.importPreview(w.ho, w.campaign.id, file);
    expect(p.counts).toEqual({ approve: 1, reject: 1, alreadyDone: 1, refused: 2, noDecision: 0 });
    expect(p.totals).toEqual({ approvePaise: 5_000, rejectPaise: 7_000 }); // from the DB, never the sheet's 99999
    const reasons = p.skipped.map((s) => s.reason);
    expect(reasons).toHaveLength(3);
    expect(reasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/needs a remark/),
        expect.stringMatching(/Already approved/),
        expect.stringMatching(/not a card of this campaign/),
      ]),
    );
    // Nothing written by the preview.
    expect((await prisma.scratchCard.findUniqueOrThrow({ where: { id: r1.cards[0].id } })).approvalStatus).toBe('PENDING');

    // A different file than the preview is refused.
    await expect(svc.importConfirm(w.ho, w.campaign.id, file, 'f'.repeat(64), p.previewId)).rejects.toThrow(/not the file you previewed/);

    const c = await svc.importConfirm(w.ho, w.campaign.id, file, p.fileSha256, p.previewId);
    expect(c).toMatchObject({ approved: 1, rejected: 1, approvedPaise: 5_000, rejectedPaise: 7_000 });
    expect(c.skipped).toHaveLength(3);
    // r2 fully decided (rejected) ⇒ no message; r1 still has a pending card ⇒ none yet.
    expect(c.messagesQueued).toBe(0);
    const imp = await prisma.scratchApprovalImport.findUniqueOrThrow({ where: { id: c.importId } });
    expect(imp).toMatchObject({ applied: 2, skipped: 3, rows: 5 });
    expect((imp.skippedRows as unknown[]).length).toBe(3);
    expect(await prisma.auditLog.count({ where: { action: 'IMPORT', entityId: c.importId } })).toBe(1);
    expect((await prisma.scratchCard.findUniqueOrThrow({ where: { id: r1.cards[0].id } })).amountPaise).toBe(5_000n);

    // Same file again: nothing changes, every decided row is reported.
    const again = await svc.importConfirm(w.ho, w.campaign.id, file, p.fileSha256, p.previewId);
    expect(again).toMatchObject({ approved: 0, rejected: 0 });
    expect(again.skipped.filter((s) => s.kind === 'ALREADY_DONE')).toHaveLength(3);

    // Finish r1 by import ⇒ its "approved" message is queued for the drain (once).
    const fin = sheetOf([
      ['Card number', 'Redemption ref', 'Decision', 'Decision remark'],
      [r1.cards[1].cardNumber, r1.redemption.ref, 'REJECTED', 'duplicate'],
    ]);
    const pf = await svc.importPreview(w.ho, w.campaign.id, fin);
    const cf = await svc.importConfirm(w.ho, w.campaign.id, fin, pf.fileSha256, pf.previewId);
    expect(cf.messagesQueued).toBe(1);
    const msgs = await approvedMsgs(r1.redemption.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].status).toBe('QUEUED');
  });

  // ── audit 2026-12-02 ─────────────────────────────────────────────────────────────────────────────────────────

  const filled = (rows: { cardNumber: string; ref: string; decision: string; remark?: string }[]) =>
    sheetOf([['Card number', 'Redemption ref', 'Decision', 'Decision remark'], ...rows.map((r) => [r.cardNumber, r.ref, r.decision, r.remark ?? ''])]);

  it('preview is a server step: confirm without / with a foreign / with another file’s preview id is refused', async () => {
    const w = await tenant();
    const r1 = await w.redeem([1_000n]);
    const file = filled([{ cardNumber: r1.cards[0].cardNumber, ref: r1.redemption.ref, decision: 'APPROVED' }]);
    const p = await svc.importPreview(w.ho, w.campaign.id, file);
    expect(p.previewId).toEqual(expect.any(String));
    expect(await prisma.auditLog.count({ where: { id: p.previewId, entityType: 'ScratchApprovalImportPreview', entityId: w.campaign.id } })).toBe(1);
    await expect(svc.importConfirm(w.ho, w.campaign.id, file, p.fileSha256, undefined)).rejects.toThrow(/Preview the file/);
    const other = filled([{ cardNumber: r1.cards[0].cardNumber, ref: r1.redemption.ref, decision: 'REJECTED', remark: 'x' }]);
    const po = await svc.importPreview(w.ho, w.campaign.id, other);
    await expect(svc.importConfirm(w.ho, w.campaign.id, file, p.fileSha256, po.previewId)).rejects.toThrow(/not previewed here/);
    // Another tenant's HO can't use this tenant's preview (and can't even see the campaign).
    const b = await tenant();
    await expect(svc.importConfirm(b.ho, b.campaign.id, file, p.fileSha256, p.previewId)).rejects.toThrow(/not previewed here/);
    // An hour-old preview must be redone.
    await prisma.auditLog.update({ where: { id: p.previewId }, data: { createdAt: new Date(Date.now() - 61 * 60_000) } });
    await expect(svc.importConfirm(w.ho, w.campaign.id, file, p.fileSha256, p.previewId)).rejects.toThrow(/more than an hour old/);
    expect((await prisma.scratchCard.findUniqueOrThrow({ where: { id: r1.cards[0].id } })).approvalStatus).toBe('PENDING');
  });

  itTwoConnections('import in parts: every part applied in its own transaction; one "approved" message per redemption; totals on the record', async () => {
    const w = await tenant();
    const reds: Awaited<ReturnType<typeof w.redeem>>[] = [];
    for (let i = 0; i < 5; i++) reds.push(await w.redeem([1_000n, 2_000n]));
    const file = filled(reds.flatMap((r) => r.cards.map((c) => ({ cardNumber: c.cardNumber, ref: r.redemption.ref, decision: 'APPROVED' }))));
    const p = await svc.importPreview(w.ho, w.campaign.id, file);
    svc.importPartSize = 2;
    try {
      const c = await svc.importConfirm(w.ho, w.campaign.id, file, p.fileSha256, p.previewId);
      expect(c.parts.map((x) => [x.redemptions, x.applied, x.ok])).toEqual([[2, 4, true], [2, 4, true], [1, 2, true]]);
      expect(c).toMatchObject({ approved: 10, approvedPaise: 15_000, messagesQueued: 5, partsFailed: 0, partsNote: null });
      for (const r of reds) expect(await approvedMsgs(r.redemption.id)).toHaveLength(1);
      const imp = await prisma.scratchApprovalImport.findUniqueOrThrow({ where: { id: c.importId } });
      expect(imp).toMatchObject({ applied: 10, totalPaise: 15_000n, skipped: 0 });
    } finally {
      svc.importPartSize = 500;
    }
  });

  itServer('an import already running for the campaign ⇒ plain 409; decisions on cards still go through meanwhile', async () => {
    const w = await tenant();
    const r1 = await w.redeem([1_000n]);
    const r2 = await w.redeem([2_000n]);
    const file = filled([{ cardNumber: r1.cards[0].cardNumber, ref: r1.redemption.ref, decision: 'APPROVED' }]);
    const p = await svc.importPreview(w.ho, w.campaign.id, file);
    // Hold the campaign's import lock the way a running import does (advisory, on its own connection).
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    let lockedSignal!: () => void;
    const locked = new Promise<void>((res) => (lockedSignal = res));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('scratch_approval_import'), hashtext(${w.campaign.id}))::text AS ok`;
        lockedSignal();
        await held;
      },
      { timeout: 60_000 },
    );
    await Promise.race([locked, holder]); // a failing holder surfaces at once instead of hanging the test
    try {
      const err = await svc.importConfirm(w.ho, w.campaign.id, file, p.fileSha256, p.previewId).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toMatch(/already running for this campaign/);
      // No redemption row is locked by an import's lock — a single decision completes at once.
      const one = await svc.decideOne(w.ho, r2.cards[0].id, 'APPROVED', undefined);
      expect(one.card.approvalStatus).toBe('APPROVED');
    } finally {
      release();
      await holder;
    }
    expect((await prisma.scratchCard.findUniqueOrThrow({ where: { id: r1.cards[0].id } })).approvalStatus).toBe('PENDING');
    // Lock gone ⇒ the same preview now applies.
    const c = await svc.importConfirm(w.ho, w.campaign.id, file, p.fileSha256, p.previewId);
    expect(c.approved).toBe(1);
  });

  itServer('two imports of one file at once: each card decided once, one "approved" message per redemption', async () => {
    const w = await tenant();
    const reds: Awaited<ReturnType<typeof w.redeem>>[] = [];
    for (let i = 0; i < 6; i++) reds.push(await w.redeem([1_000n, 2_000n]));
    const file = filled(reds.flatMap((r) => r.cards.map((c) => ({ cardNumber: c.cardNumber, ref: r.redemption.ref, decision: 'APPROVED' }))));
    const p = await svc.importPreview(w.ho, w.campaign.id, file);
    const res = await Promise.allSettled([1, 2, 3].map(() => svc.importConfirm(w.ho, w.campaign.id, file, p.fileSha256, p.previewId)));
    for (const r of res) if (r.status === 'rejected') expect(r.reason.message).toMatch(/already running/);
    const ok = res.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof svc.importConfirm>>> => r.status === 'fulfilled');
    expect(ok.reduce((n, r) => n + r.value.approved, 0)).toBe(12);
    for (const r of reds) expect(await approvedMsgs(r.redemption.id)).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchCard', entityId: { in: reds.flatMap((r) => r.cards.map((c) => c.id)) } } })).toBe(12);
  });

  itTwoConnections('screen lists are capped (counts complete); the full not-applied list is an Excel; record + audit agree', async () => {
    const w = await tenant();
    const r1 = await w.redeem([1_000n]);
    const blanks = Array.from({ length: 205 }, (_, i) => ({ cardNumber: `PL-BLANK${i}`, ref: 'SC-X', decision: '' }));
    const file = filled([{ cardNumber: r1.cards[0].cardNumber, ref: r1.redemption.ref, decision: 'APPROVED' }, ...blanks]);
    const p = await svc.importPreview(w.ho, w.campaign.id, file);
    expect(p.counts.noDecision).toBe(205);
    expect(p).toMatchObject({ noDecisionTotal: 205, noDecisionTruncated: true, skippedTotal: 0 });
    expect(p.noDecision).toHaveLength(200);
    const pre = await svc.previewNotAppliedXlsx(w.ho, w.campaign.id, file);
    expect(XLSX.utils.sheet_to_json(XLSX.read(pre.buffer, { type: 'buffer' }).Sheets['Not applied'])).toHaveLength(205);
    const c = await svc.importConfirm(w.ho, w.campaign.id, file, p.fileSha256, p.previewId);
    expect(c).toMatchObject({ approved: 1, noDecisionTotal: 205, skippedTotal: 0 });
    expect(c.noDecision).toHaveLength(200);
    const imp = await prisma.scratchApprovalImport.findUniqueOrThrow({ where: { id: c.importId } });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'IMPORT', entityId: c.importId } });
    expect(imp.skipped).toBe(205);
    expect((audit.newValues as { skipped: number }).skipped).toBe(imp.skipped);
    const after = await svc.importNotAppliedXlsx(w.ho, w.campaign.id, c.importId);
    expect(XLSX.utils.sheet_to_json(XLSX.read(after.buffer, { type: 'buffer' }).Sheets['Not applied'])).toHaveLength(205);
    // Another tenant can't read this import's rows.
    const b = await tenant();
    await expect(svc.importNotAppliedXlsx(b.ho, w.campaign.id, c.importId)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('approvals row: a SENT "approved" message reported NOT delivered is red; a claimed-but-stuck one is "never sent"', async () => {
    const w = await tenant();
    const a = await w.redeem([1_000n]);
    const b = await w.redeem([2_000n]);
    await svc.decideOne(w.ho, a.cards[0].id, 'APPROVED', undefined);
    await svc.decideOne(w.ho, b.cards[0].id, 'APPROVED', undefined);
    const receipt = await prisma.messageDeliveryReceipt.create({
      data: { clientId: w.t, channel: 'WHATSAPP', crqid: `crq-${rid()}`, status: 'FAILED', failureReason: 'number blocked' },
    });
    const [ma] = await approvedMsgs(a.redemption.id);
    await prisma.scratchMessage.update({ where: { id: ma.id }, data: { status: 'SENT', receiptId: receipt.id } });
    const [mb] = await approvedMsgs(b.redemption.id);
    await prisma.scratchMessage.update({ where: { id: mb.id }, data: { status: 'QUEUED', sentAt: null, attemptedAt: new Date(Date.now() - 5 * 60_000) } });
    const list = await svc.list(w.ho, w.campaign.id, { status: 'APPROVED' });
    const rowA = list.items.find((i) => i.cardId === a.cards[0].id)!;
    const rowB = list.items.find((i) => i.cardId === b.cards[0].id)!;
    expect(rowA.approvedMessage).toMatchObject({ status: 'FAILED', problem: true, error: expect.stringMatching(/^Not delivered: number blocked/), hint: expect.stringMatching(/Payments → Outlet messages/) });
    expect(rowB.approvedMessage).toMatchObject({ status: 'NEVER_SENT', problem: true });
    // §10A: the terminal failure is persisted onto the scratch row.
    expect((await prisma.scratchMessage.findUniqueOrThrow({ where: { id: ma.id } })).status).toBe('FAILED');
  });

  it('list: "Show more" pages do not re-run the whole-campaign summary', async () => {
    const w = await tenant();
    await w.redeem([1_000n, 2_000n]);
    const p1 = await svc.list(w.ho, w.campaign.id, { limit: 1 });
    expect(p1.summary).not.toBeNull();
    const p2 = await svc.list(w.ho, w.campaign.id, { limit: 1, cursor: p1.nextCursor! });
    expect(p2.summary).toBeNull();
    expect(p2.items).toHaveLength(1);
  });

  it('export is streamed and still round-trips (header-only file when nothing matches)', async () => {
    const w = await tenant();
    const exp = await svc.exportXlsx(w.ho, w.campaign.id, {});
    expect(exp.rows).toBe(0);
    const wb = XLSX.read(exp.buffer, { type: 'buffer' });
    expect(XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets.Approvals, { header: 1 })[0]).toEqual(expect.arrayContaining(['Card number', 'Redemption ref', 'Decision', 'Decision remark']));
  });
});

function sheetOf(rows: unknown[][]): Express.Multer.File {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Approvals');
  return { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer, originalname: 'a.xlsx' } as Express.Multer.File;
}
