/**
 * 1b B3 / B4 — redemption-history Excel + unclaimed links × REAL Postgres (SCRATCH-CARD-MODULE-DESIGN.md §1 Phase 1b,
 * §5.2 *1b*, §8.2). Proves on the real schema: SALES masking of unrevealed amounts in the parsed .xlsx; ZNM / NSM
 * allowed vs SO / ASM 403; team scoping (removed reps included, a sibling team excluded); tenant isolation (another
 * tenant's campaign is "not found", its rows never appear); MIS read-only (no resend on any row); unclaimed =
 * LINK_SENT / OPENED / UPI_CAPTURED only; the history card count (relation filter) and cursor batches.
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_ADMIN_URL=postgresql://…@localhost:55432/postgres npx jest --config ./test/jest-e2e.json scratch-history --maxWorkers=1
 *   (or WRE_PG_EMBEDDED=pglite …). Neither set → skipped.
 */
import { randomBytes } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as XLSX from 'xlsx';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchAllocationService } from '../src/scratch/allocation/scratch-allocation.service';
import { ScratchReportsService } from '../src/scratch/reports/scratch-reports.service';
import { ScratchHistoryService } from '../src/scratch/reports/scratch-history.service';
import { NO_MESSAGE_TEXT } from '../src/scratch/reports/history.rules';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(180_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const rid = () => randomBytes(4).toString('hex');
const sheet = (buf: Buffer, name: string) => XLSX.utils.sheet_to_json<Record<string, unknown>>(XLSX.read(buf, { type: 'buffer' }).Sheets[name]);

d(`Scratch history + unclaimed × real Postgres (B3/B4) [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: ScratchHistoryService;

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 10 });
    prisma = db.prisma();
    const ps = prisma as unknown as PrismaService;
    const reports = new ScratchReportsService(ps, new ScratchAllocationService(ps));
    svc = new ScratchHistoryService(ps, reports);
    console.log(`[B3/B4] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  /**
   * Tenant: N(NSM) → Z(ZNM) → A(ASM) → S(SO) → X(XSR) + R(XSR, removed later); Z2(ZNM, sibling zone) → Y(XSR).
   * Redemptions: X (OPENED, 1 revealed + 1 hidden), R (LINK_SENT), Y (UPI_CAPTURED), X2 (SCRATCHED — not unclaimed).
   */
  async function world() {
    const t = `t${rid()}`;
    await prisma.client.create({
      data: {
        id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(),
        branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      },
    });
    const lvl: Record<string, string> = {};
    for (const [i, code] of ['XSR', 'SO', 'ASM', 'ZNM', 'NSM'].entries()) {
      lvl[code] = (await prisma.salesHierarchyLevel.create({ data: { clientId: t, code, name: code, level: i + 1 } })).id;
    }
    const ids: Record<string, string> = {};
    const jwt: Record<string, JwtPayload> = {};
    const mk = async (key: string, parent: string | null, role: string, code: string) => {
      const userId = `u_${key}_${rid()}`;
      await prisma.user.create({ data: { id: userId, clientId: t, phone: `9${rid()}`, name: `Person ${key}`, role: role as never, status: 'ACTIVE' } });
      const su = await prisma.salesUser.create({
        data: { clientId: t, userId, hierarchyLevelId: lvl[code], employeeCode: `E-${key}`, reportingToId: parent ? ids[parent] : null },
      });
      ids[key] = su.id;
      jwt[key] = { sub: userId, role, clientId: t, phone: '', name: key };
    };
    await mk('N', null, 'SALES_HO', 'NSM');
    await mk('Z', 'N', 'SALES_STATE_HEAD', 'ZNM');
    await mk('A', 'Z', 'SALES_ASM', 'ASM');
    await mk('S', 'A', 'SALES_SO', 'SO');
    await mk('X', 'S', 'SALES_ISR', 'XSR');
    await mk('R', 'S', 'SALES_ISR', 'XSR');
    await mk('Z2', 'N', 'SALES_STATE_HEAD', 'ZNM');
    await mk('Y', 'Z2', 'SALES_ISR', 'XSR');
    const staff = async (role: string) => {
      const id = `u_${role}_${rid()}`;
      await prisma.user.create({ data: { id, clientId: t, phone: `8${rid()}`, name: role, role: role as never, status: 'ACTIVE' } });
      return { sub: id, role, clientId: t, phone: '', name: role } as JwtPayload;
    };
    const admin = await staff('CLIENT_ADMIN');
    const mis = await staff('MIS_USER');
    const campaign = await prisma.scratchCampaign.create({
      data: {
        clientId: t, code: 'DIW', name: 'Diwali', cardPrefix: 'PL', createdById: admin.sub, redemptionOn: true,
        startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 86_400_000),
      },
    });
    const club = await prisma.scratchClub.create({ data: { clientId: t, campaignId: campaign.id, name: 'Gold', sortOrder: 1, minCases: 1, capPerOutlet: 6, hasCards: true } });
    const batch = await prisma.scratchStockBatch.create({
      data: { clientId: t, campaignId: campaign.id, source: 'FORM', lines: [], cardCount: 10, totalPaise: 0n, createdById: admin.sub },
    });
    let n = 0;
    const redeem = async (rep: string, outletCode: string, progress: string, zoneKey: string, cards: { amount: bigint; revealed: boolean; utr?: string }[]) => {
      const outlet = await prisma.scratchOutlet.create({ data: { clientId: t, campaignId: campaign.id, outletCode, outletCodeKey: outletCode, inList: true, nameSource: 'NONE' } });
      const r = await prisma.scratchRedemption.create({
        data: {
          clientId: t, campaignId: campaign.id, outletId: outlet.id, clubId: club.id, ref: `SC-DIW-${outletCode}`,
          redeemedByUserId: jwt[rep].sub, redeemedBySalesUserId: ids[rep], zoneKey, outletMobile: `98765${outletCode.slice(-5)}`,
          casesBefore: 0, casesAfter: 10, cardCount: cards.length, totalAmountPaise: cards.reduce((s, c) => s + c.amount, 0n),
          otpCodeId: `otp-${rid()}`, idempotencyKey: `k-${rid()}`, linkTokenHash: `h-${rid()}`, linkIssuedAt: new Date(Date.now() - 2 * 86_400_000),
          outletProgress: progress as never,
        },
      });
      for (const [i, c] of cards.entries()) {
        await prisma.scratchCard.create({
          data: {
            clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id, cardNumber: `PL-${t}-${n++}`, status: 'ISSUED',
            redemptionId: r.id, slot: i + 1, amountPaise: c.amount, zoneKey, drawnAt: new Date(), revealedAt: c.revealed ? new Date() : null,
            approvalStatus: c.utr ? 'APPROVED' : 'PENDING', ...(c.utr ? { payoutStatus: 'PAID', utr: c.utr, paidAt: new Date(), approvedAt: new Date() } : {}),
          },
        });
      }
      return r;
    };
    const rX = await redeem('X', '1000001', 'OPENED', ids.Z, [{ amount: 5_000n, revealed: true, utr: 'UTR-555' }, { amount: 987_600n, revealed: false }]);
    const rR = await redeem('R', '1000002', 'LINK_SENT', ids.Z, [{ amount: 10_000n, revealed: false }]);
    const rY = await redeem('Y', '1000003', 'UPI_CAPTURED', ids.Z2, [{ amount: 20_000n, revealed: false }]);
    const rX2 = await redeem('X', '1000004', 'SCRATCHED', ids.Z, [{ amount: 30_000n, revealed: true }]);
    // X: WhatsApp link never sent (QUEUED 10 min), no SMS row at all. R: SMS failed. Both carry the CURRENT link
    // (bodyVarsRef.linkTokenHash = the redemption's hash, as the sender writes it) — fc174e6b: only those count.
    await prisma.scratchMessage.create({
      data: { clientId: t, campaignId: campaign.id, redemptionId: rX.id, kind: 'LINK', channel: 'WHATSAPP', status: 'QUEUED', bodyVarsRef: { linkTokenHash: rX.linkTokenHash }, phoneMasked: '••01', phoneHash: 'x', createdAt: new Date(Date.now() - 600_000) },
    });
    await prisma.scratchMessage.create({
      data: { clientId: t, campaignId: campaign.id, redemptionId: rR.id, kind: 'LINK', channel: 'SMS', status: 'FAILED', bodyVarsRef: { linkTokenHash: rR.linkTokenHash }, error: 'DLT refused', phoneMasked: '••02', phoneHash: 'x' },
    });
    await prisma.salesUser.update({ where: { id: ids.R }, data: { deletedAt: new Date(), isActive: false } });
    return { t, ids, jwt, admin, mis, campaignId: campaign.id, rX, rR, rY, rX2 };
  }

  it('ZNM history file: own zone only (removed rep included, sibling zone excluded), unrevealed amounts hidden, one row per card', async () => {
    const w = await world();
    const out = await svc.historyXlsx(w.jwt.Z, w.campaignId, {});
    const rows = sheet(out.buffer, 'Card history');
    expect(rows.map((r) => r['Redemption ref']).sort()).toEqual(['SC-DIW-1000001', 'SC-DIW-1000001', 'SC-DIW-1000002', 'SC-DIW-1000004']);
    // only the revealed cards carry a number; 9,876 and 100 (unrevealed) never appear in the amount column
    expect(rows.map((r) => String(r['Amount (₹)'])).sort()).toEqual(['300', '50', 'Hidden until scratched', 'Hidden until scratched'].sort());
    const x = rows.filter((r) => r['Redemption ref'] === 'SC-DIW-1000001');
    expect(x.map((r) => r['Amount (₹)'])).toEqual([50, 'Hidden until scratched']);
    expect(x[0]).toMatchObject({ UTR: 'UTR-555', Payout: 'Paid', Approval: 'Approved', Zone: 'Person Z · E-Z' });
    expect(x[0]['Managers above']).toBe('SO: Person S (E-S) › ASM: Person A (E-A) › ZNM: Person Z (E-Z) › NSM: Person N (E-N)');
    // Owner rule 2026-12-07 (fc174e6b, reports.rules `seesDelivery`): the sales team never sees WhatsApp/SMS delivery —
    // the ZNM file has NO delivery columns at all; head office / MIS files keep them (asserted below).
    expect(Object.keys(x[0])).not.toContain('WhatsApp link');
    expect(Object.keys(x[0])).not.toContain('SMS link');
    expect(JSON.stringify(rows)).not.toMatch(/Never sent|DLT refused/);
    for (const staff of [w.admin, w.mis]) {
      const full = sheet((await svc.historyXlsx(staff, w.campaignId, {})).buffer, 'Card history');
      const fx = full.find((r) => r['Redemption ref'] === 'SC-DIW-1000001')!;
      expect(fx['WhatsApp link']).toMatch(/^Never sent/);
      expect(fx['SMS link']).toBe(NO_MESSAGE_TEXT); // copy changed in fc174e6b (current-link-only delivery)
      expect(full.find((r) => r['Redemption ref'] === 'SC-DIW-1000002')!['SMS link']).toBe('Failed — DLT refused');
    }
    expect(rows.find((r) => r['Redemption ref'] === 'SC-DIW-1000002')!['Redeemed by']).toBe('Person R (removed)');
    expect(rows.find((r) => r['Redemption ref'] === 'SC-DIW-1000004')!['Amount (₹)']).toBe(300);
    const audit = await prisma.auditLog.findFirst({ where: { entityType: 'ScratchRedemptionHistoryExport', entityId: w.campaignId } });
    expect(audit).toMatchObject({ action: 'EXPORT', newValues: { redemptions: 3, cards: 4 } });
  });

  it('NSM allowed (whole downline); SO and ASM refused with a plain 403', async () => {
    const w = await world();
    const n = sheet((await svc.historyXlsx(w.jwt.N, w.campaignId, {})).buffer, 'Card history');
    expect(new Set(n.map((r) => r['Redemption ref']))).toEqual(new Set(['SC-DIW-1000001', 'SC-DIW-1000002', 'SC-DIW-1000003', 'SC-DIW-1000004']));
    expect(n.map((r) => r['Amount (₹)']).filter((a) => typeof a === 'number').sort()).toEqual([300, 50]);
    await expect(svc.historyXlsx(w.jwt.S, w.campaignId, {})).rejects.toThrow(/Zonal \(ZNM\) and National \(NSM\) heads/);
    await expect(svc.historyXlsx(w.jwt.A, w.campaignId, {})).rejects.toThrow(/Zonal \(ZNM\) and National \(NSM\) heads/);
    await expect(svc.unclaimedXlsx(w.jwt.S, w.campaignId, {})).rejects.toThrow(/Zonal \(ZNM\) and National \(NSM\) heads/);
  });

  it('HO / MIS: every amount; MIS unclaimed rows are never resendable', async () => {
    const w = await world();
    const ho = sheet((await svc.historyXlsx(w.admin, w.campaignId, {})).buffer, 'Card history');
    expect(ho).toHaveLength(5);
    expect(ho.map((r) => r['Amount (₹)'])).toContain(9876);
    const mis = await svc.unclaimed(w.mis, w.campaignId, {});
    expect(mis.items.length).toBe(3);
    expect(mis.items.every((i) => i.canResend === false)).toBe(true);
    expect(mis.readOnly).toBe(true);
  });

  it('unclaimed: LINK_SENT / OPENED / UPI_CAPTURED only; SO team-scoped + masked; never-sent channels are problems', async () => {
    const w = await world();
    const so = await svc.unclaimed(w.jwt.S, w.campaignId, {});
    expect(so.items.map((i) => i.ref).sort()).toEqual(['SC-DIW-1000001', 'SC-DIW-1000002']);
    expect(JSON.stringify(so)).not.toContain('987600');
    // Owner rule 2026-12-07 (fc174e6b): SALES rows carry NO delivery data (delivery + deliveryProblem null).
    expect(so.items.every((i) => i.canResend && i.delivery === null && i.deliveryProblem === null)).toBe(true);
    expect(JSON.stringify(so)).not.toMatch(/NEVER_SENT|DLT refused/);
    const x = so.items.find((i) => i.ref === 'SC-DIW-1000001')!;
    // Head office and MIS still get it, on the same rows.
    for (const staff of [w.admin, w.mis]) {
      const full = await svc.unclaimed(staff, w.campaignId, {});
      expect(full.items.every((i) => i.deliveryProblem === true)).toBe(true);
      const fx = full.items.find((i) => i.ref === 'SC-DIW-1000001')!;
      expect(fx.delivery).toEqual([expect.objectContaining({ channel: 'WHATSAPP', status: 'NEVER_SENT', problem: true })]);
    }
    // Days waiting count from the redemption (created just now), not from the last link (2 days ago).
    expect(x.daysWaiting).toBe(0);
    const ho = await svc.unclaimed(w.admin, w.campaignId, { limit: 2 });
    expect(ho.total).toBe(3);
    expect(ho.items).toHaveLength(2);
    const next = await svc.unclaimed(w.admin, w.campaignId, { limit: 2, cursor: ho.nextCursor! });
    expect(next.items).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
    const file = sheet((await svc.unclaimedXlsx(w.jwt.Z, w.campaignId, {})).buffer, 'Unclaimed links');
    expect(file.map((r) => r['Redemption ref']).sort()).toEqual(['SC-DIW-1000001', 'SC-DIW-1000002']);
    // The ZNM (sales) unclaimed file has no delivery columns; the HO / MIS file does.
    expect(Object.keys(file[0])).not.toContain('SMS link');
    expect(Object.keys(file[0])).not.toContain('WhatsApp link');
    for (const staff of [w.admin, w.mis]) {
      const full = sheet((await svc.unclaimedXlsx(staff, w.campaignId, {})).buffer, 'Unclaimed links');
      expect(full.find((r) => r['Redemption ref'] === 'SC-DIW-1000002')!['SMS link']).toBe('Failed — DLT refused');
      expect(full.find((r) => r['Redemption ref'] === 'SC-DIW-1000001')!['WhatsApp link']).toMatch(/^Never sent/);
    }
  });

  it('unclaimed paging is stable across a resend (immutable createdAt + id order) and "not delivered" includes a channel with no link', async () => {
    const w = await world();
    const seen: string[] = [];
    let page = await svc.unclaimed(w.admin, w.campaignId, { limit: 1 });
    seen.push(...page.items.map((i) => i.id));
    // A resend on the row already shown moves its linkIssuedAt to now — it must not reappear / push another row off.
    await prisma.scratchRedemption.update({ where: { id: page.items[0].id }, data: { linkIssuedAt: new Date(), linkSendCount: { increment: 1 } } });
    while (page.nextCursor) {
      page = await svc.unclaimed(w.admin, w.campaignId, { limit: 1, cursor: page.nextCursor });
      seen.push(...page.items.map((i) => i.id));
    }
    expect(seen.sort()).toEqual([w.rX.id, w.rR.id, w.rY.id].sort());
    // rY has NO link message at all (red on screen) — the server filter must agree.
    const problem = await svc.unclaimed(w.admin, w.campaignId, { delivery: 'problem' });
    expect(problem.items.map((i) => i.id).sort()).toEqual([w.rX.id, w.rR.id, w.rY.id].sort());
    expect(problem.items.every((i) => i.deliveryProblem)).toBe(true);
  });

  it('ZNM history file leaves out the head-office remark + payout failure columns; HO file has them', async () => {
    const w = await world();
    await prisma.scratchCard.updateMany({ where: { redemptionId: w.rX.id, approvalStatus: 'APPROVED' }, data: { approvalRemark: 'HO note: check SAP', payoutFailureReason: 'old failure' } });
    const z = sheet((await svc.historyXlsx(w.jwt.Z, w.campaignId, {})).buffer, 'Card history');
    expect(Object.keys(z[0])).not.toContain('Approval remark');
    expect(Object.keys(z[0])).not.toContain('Payout failure reason');
    expect(JSON.stringify(z)).not.toMatch(/HO note|old failure/);
    const ho = sheet((await svc.historyXlsx(w.admin, w.campaignId, {})).buffer, 'Card history');
    expect(ho.find((r) => r['Approval remark'] === 'HO note: check SAP')).toBeTruthy();
  });

  it('tenant isolation: another tenant cannot open this campaign, and its own reports never include these rows', async () => {
    const a = await world();
    const b = await world();
    await expect(svc.historyXlsx(b.admin, a.campaignId, {})).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.unclaimed(b.admin, a.campaignId, {})).rejects.toBeInstanceOf(NotFoundException);
    const bRows = sheet((await svc.historyXlsx(b.admin, b.campaignId, {})).buffer, 'Card history');
    expect(bRows).toHaveLength(5);
    const bUn = await svc.unclaimed(b.admin, b.campaignId, {});
    expect(bUn.items.map((i) => i.id)).not.toContain(a.rX.id);
  });
});
