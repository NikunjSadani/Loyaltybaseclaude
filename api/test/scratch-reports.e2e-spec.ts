/**
 * WP-W7 — scratch staff-screen reads × REAL Postgres (SCRATCH-CARD-MODULE-DESIGN.md §5.2, §6 rule 4, §8.2).
 * Proves the raw SQL (DISTINCT ON latest-message counters, FILTER aggregates, waiting rows, audit-log forced-off-ratio
 * sum, problem-delivery filter) on the real schema, plus the D1′ masking end-to-end: a SALES manager's list, export
 * and dashboard never carry an unrevealed amount; HO sees them; tenant isolation; removed reps stay in the team.
 *
 * HOW TO RUN (never against a shared DB — the harness refuses non-localhost hosts and never reads DATABASE_URL):
 *   WRE_PG_EMBEDDED=pglite npx jest --config ./test/jest-e2e.json scratch-reports --maxWorkers=1
 *   (or WRE_PG_ADMIN_URL=postgresql://…@localhost:55432/postgres …). Neither set → skipped.
 */
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { ScratchAllocationService } from '../src/scratch/allocation/scratch-allocation.service';
import { ScratchReportsService } from '../src/scratch/reports/scratch-reports.service';
import { ScratchMessengerService } from '../src/scratch/redeem/scratch-messenger.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DisposableDb, disposableMode, startDisposableDb } from './support/disposable-postgres';

jest.setTimeout(180_000);

const MODE = disposableMode();
const d = MODE ? describe : describe.skip;
const rid = () => randomBytes(4).toString('hex');

d(`Scratch reports × real Postgres (W7) [${MODE ?? 'skipped'}]`, () => {
  let db: DisposableDb;
  let prisma: PrismaClient;
  let svc: ScratchReportsService;

  beforeAll(async () => {
    db = await startDisposableDb({ poolSize: 10 });
    prisma = db.prisma();
    const ps = prisma as unknown as PrismaService;
    svc = new ScratchReportsService(ps, new ScratchAllocationService(ps));
    console.log(`[W7] ${db.mode} database ${db.databaseName}: ${db.migrationsApplied} migrations applied`);
  });
  afterAll(async () => {
    if (db) await db.dispose();
  });

  /** Tenant: N(NSM) → Z(ZNM) → A(ASM) → X(XSR) + R(XSR, removed later). Campaign, one club, 3 redemptions. */
  async function world() {
    const t = `t${rid()}`;
    await prisma.client.create({
      data: {
        id: t, internalName: t, status: 'ACTIVE', onboardedAt: new Date(),
        branding: {}, features: { scratchCards: true }, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      },
    });
    const lvl: Record<string, string> = {};
    for (const [i, code] of ['XSR', 'ASM', 'ZNM', 'NSM'].entries()) {
      lvl[code] = (await prisma.salesHierarchyLevel.create({ data: { clientId: t, code, name: code, level: i + 1 } })).id;
    }
    const ids: Record<string, string> = {};
    const jwt: Record<string, JwtPayload> = {};
    const mk = async (key: string, parent: string | null, role: string, code: string, zone: string | null = null) => {
      const userId = `u_${key}_${rid()}`;
      await prisma.user.create({ data: { id: userId, clientId: t, phone: `9${rid()}`, name: `Person ${key}`, role: role as never, status: 'ACTIVE' } });
      const su = await prisma.salesUser.create({
        data: { clientId: t, userId, hierarchyLevelId: lvl[code], employeeCode: `E-${key}`, reportingToId: parent ? ids[parent] : null, zone },
      });
      ids[key] = su.id;
      jwt[key] = { sub: userId, role, clientId: t, phone: '', name: key };
    };
    await mk('N', null, 'SALES_HO', 'NSM');
    await mk('Z', 'N', 'SALES_STATE_HEAD', 'ZNM'); // the zone of A / X / R (zone = the ZNM above, owner 2026-12-01)
    await mk('A', 'Z', 'SALES_ASM', 'ASM');
    await mk('X', 'A', 'SALES_ISR', 'XSR');
    await mk('R', 'A', 'SALES_ISR', 'XSR');
    await mk('L', 'N', 'SALES_ISR', 'XSR', 'NORTH'); // no ZNM above → UNZONED (free-text SalesUser.zone ignored)
    const adminId = `u_admin_${rid()}`;
    await prisma.user.create({ data: { id: adminId, clientId: t, phone: `8${rid()}`, name: 'HO', role: 'CLIENT_ADMIN', status: 'ACTIVE' } });
    const admin: JwtPayload = { sub: adminId, role: 'CLIENT_ADMIN', clientId: t, phone: '', name: 'HO' };
    const campaign = await prisma.scratchCampaign.create({
      data: {
        clientId: t, code: 'DIW', name: 'Diwali', cardPrefix: 'PL', createdById: adminId, redemptionOn: true,
        startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 86_400_000),
      },
    });
    const club = await prisma.scratchClub.create({ data: { clientId: t, campaignId: campaign.id, name: 'Gold', sortOrder: 1, minCases: 1, capPerOutlet: 6, hasCards: true } });
    const batch = await prisma.scratchStockBatch.create({
      data: { clientId: t, campaignId: campaign.id, source: 'FORM', lines: [], cardCount: 10, totalPaise: 0n, createdById: adminId },
    });
    let n = 0;
    const card = (over: Record<string, unknown>) =>
      prisma.scratchCard.create({ data: { clientId: t, campaignId: campaign.id, clubId: club.id, stockBatchId: batch.id, cardNumber: `PL-${String(n++).padStart(8, '0')}`, ...over } });
    // Stock: 2 in pool, 1 held by A, 1 held by R (removed later → M3 tile).
    await card({});
    await card({});
    await card({ status: 'HELD', holderSalesUserId: ids.A });
    await card({ status: 'HELD', holderSalesUserId: ids.R });

    const redeem = async (rep: string, outletCode: string, inList: boolean, zoneKey: string, cards: { amount: bigint; revealed: boolean }[]) => {
      const outlet = await prisma.scratchOutlet.create({
        data: { clientId: t, campaignId: campaign.id, outletCode, outletCodeKey: outletCode, inList, nameSource: 'NONE' },
      });
      const r = await prisma.scratchRedemption.create({
        data: {
          clientId: t, campaignId: campaign.id, outletId: outlet.id, clubId: club.id, ref: `SC-DIW-${outletCode}`,
          redeemedByUserId: jwt[rep].sub, redeemedBySalesUserId: ids[rep], zoneKey, outletMobile: `98765${outletCode.slice(-5)}`,
          casesBefore: 0, casesAfter: 10, cardCount: cards.length, totalAmountPaise: cards.reduce((s, c) => s + c.amount, 0n),
          otpCodeId: `otp-${rid()}`, idempotencyKey: `k-${rid()}`, linkTokenHash: `h-${rid()}`, linkIssuedAt: new Date(),
          outletProgress: cards.every((c) => c.revealed) ? 'SCRATCHED' : 'SCRATCHING',
        },
      });
      for (const [i, c] of cards.entries()) {
        await card({
          status: 'ISSUED', redemptionId: r.id, slot: i + 1, amountPaise: c.amount, zoneKey, drawnAt: new Date(),
          revealedAt: c.revealed ? new Date() : null, approvalStatus: 'PENDING',
        });
      }
      await prisma.auditLog.create({
        data: { actorId: jwt[rep].sub, action: 'CREATE', entityType: 'ScratchRedemption', entityId: r.id, metadata: { clientId: t, campaignId: campaign.id, forcedOffRatio: 1 } },
      });
      return r;
    };
    const r1 = await redeem('X', '1000001', true, ids.Z, [{ amount: 5_000n, revealed: true }, { amount: 987_600n, revealed: false }]);
    const r2 = await redeem('R', '1000002', false, ids.Z, [{ amount: 10_000n, revealed: true }]);
    const r3 = await redeem('L', '1000003', true, 'UNZONED', [{ amount: 20_000n, revealed: false }]);
    // A link message carries the link it was sent with in bodyVarsRef.linkTokenHash (as ScratchRedeemService writes it);
    // since fc174e6b only messages of the redemption's CURRENT link count as its delivery (reports.rules carriesCurrentLink).
    const current = new Map([r1, r2, r3].map((r) => [r.id, r.linkTokenHash]));
    const msg = (redemptionId: string, kind: string, channel: string, status: string, ageMs: number, receiptId: string | null = null, linkTokenHash = current.get(redemptionId)!) =>
      prisma.scratchMessage.create({
        data: {
          clientId: t, campaignId: campaign.id, redemptionId, kind: kind as never, channel: channel as never, status: status as never, phoneMasked: '••••0001', phoneHash: 'x',
          createdAt: new Date(Date.now() - ageMs), receiptId, bodyVarsRef: { redemptionId, linkTokenHash },
        },
      });
    /** A delivery receipt as the shared MSG91 webhook leaves it (§10A). `owner` ≠ t proves the read is tenant-scoped. */
    const receipt = async (channel: 'SMS' | 'WHATSAPP', status: string, failureReason: string | null = null, owner = t) =>
      (
        await prisma.messageDeliveryReceipt.create({
          data: { clientId: owner, channel, crqid: randomBytes(16).toString('hex'), eventKey: 'scratch.link', status: status as never, failureReason, sentAt: new Date() },
        })
      ).id;
    // r1: the first link's WA failed (an OLDER link — the resend replaced it, so it is no longer counted at all); the
    // resend on both channels: WA SENT (not a problem) whose receipt id points at ANOTHER tenant's receipt (must never be
    // read ⇒ "no delivery report"); SMS never sent (QUEUED 10 min).
    await msg(r1.id, 'LINK', 'WHATSAPP', 'FAILED', 900_000, null, `h-old-${rid()}`);
    await msg(r1.id, 'LINK_RESEND', 'WHATSAPP', 'SENT', 60_000, await receipt('WHATSAPP', 'DELIVERED', null, `other-${rid()}`));
    await msg(r1.id, 'LINK_RESEND', 'SMS', 'QUEUED', 600_000);
    // r2: WA accepted + DELIVERED; SMS accepted but the delivery report says FAILED (a problem, loud). r3: WA not configured.
    await msg(r2.id, 'LINK', 'WHATSAPP', 'SENT', 60_000, await receipt('WHATSAPP', 'DELIVERED'));
    await msg(r2.id, 'LINK', 'SMS', 'SENT', 60_000, await receipt('SMS', 'FAILED', 'Number blocked'));
    await msg(r3.id, 'LINK', 'WHATSAPP', 'NOT_CONFIGURED', 60_000);
    // R is removed after redeeming.
    await prisma.salesUser.update({ where: { id: ids.R }, data: { deletedAt: new Date(), isActive: false } });
    return { t, ids, jwt, admin, campaignId: campaign.id, clubId: club.id, r1, r2, r3 };
  }

  it('SALES manager (ASM): team incl. the removed rep; no unrevealed amount anywhere; ASM export refused', async () => {
    const w = await world();
    const list = await svc.redemptions(w.jwt.A, w.campaignId, {});
    expect(list.items.map((i) => i.ref).sort()).toEqual(['SC-DIW-1000001', 'SC-DIW-1000002']);
    const json = JSON.stringify(list);
    expect(json).not.toContain('987600');
    const r1 = list.items.find((i) => i.ref === 'SC-DIW-1000001')!;
    expect(r1.cards.map((c) => c.amountPaise)).toEqual(['5000', null]);
    expect(r1.totalAmountPaise).toBeNull();
    // Owner rule 2026-12-07 (fc174e6b, reports.rules `seesDelivery`): the sales team never sees WhatsApp / SMS delivery.
    expect(list.items.every((i) => i.delivery === null && i.deliveryProblem === null)).toBe(true);
    expect(json).not.toMatch(/NEVER_SENT|SENT_REPORT_GONE|Number blocked/);
    const r2 = list.items.find((i) => i.ref === 'SC-DIW-1000002')!;
    expect(r2.redeemedBy.removed).toBe(true);
    expect(r2.inList).toBe(false);
    // Head office still gets the delivery of the very same rows.
    const ho = await svc.redemptions(w.admin, w.campaignId, {});
    const h1 = ho.items.find((i) => i.ref === 'SC-DIW-1000001')!;
    expect(h1.delivery).toEqual([
      // the receipt belongs to another tenant ⇒ never read ⇒ accepted, its report is not available here
      expect.objectContaining({ channel: 'WHATSAPP', status: 'SENT_REPORT_GONE', problem: false }),
      expect.objectContaining({ channel: 'SMS', status: 'NEVER_SENT', problem: true }),
    ]);
    const h2 = ho.items.find((i) => i.ref === 'SC-DIW-1000002')!;
    expect(h2.delivery).toEqual([
      expect.objectContaining({ channel: 'WHATSAPP', status: 'DELIVERED', problem: false }),
      expect.objectContaining({ channel: 'SMS', status: 'FAILED', error: 'Not delivered: Number blocked', deliveryFailed: true, problem: true }),
    ]);
    expect(h2.deliveryProblem).toBe(true);
    await expect(svc.exportRedemptions(w.jwt.A, w.campaignId, {})).rejects.toThrow(/Zonal \(ZNM\) and National \(NSM\)/);

    const dash = await svc.dashboard(w.jwt.A, w.campaignId);
    expect(JSON.stringify(dash)).not.toContain('987600');
    expect(dash.clubs[0]).toMatchObject({ held: 1, issued: 3, revealed: 2, revealedValuePaise: '15000', created: null, issuedValuePaise: null });
    // SALES dashboard: no message counters at all (fc174e6b: `messages: null` for SALES).
    expect(dash.messages).toBeNull();
    expect(dash.notInList).toEqual({ redemptions: 1, outlets: 1 });
    expect(dash.removedHolders.total).toBe(1);
    expect(dash.zones).toBeNull();
  });

  it('ZNM export: masked rows + audit row; problem filter = the current-link problems only', async () => {
    const w = await world();
    const ex = await svc.exportRedemptions(w.jwt.Z, w.campaignId, {});
    expect(ex.items).toHaveLength(2);
    expect(JSON.stringify(ex)).not.toContain('987600');
    expect(ex.items.every((i) => i.delivery === null && i.deliveryProblem === null)).toBe(true); // sales: no delivery
    expect(await prisma.auditLog.count({ where: { entityType: 'ScratchRedemptionExport', entityId: w.campaignId } })).toBe(1);
    const prob = await svc.redemptions(w.admin, w.campaignId, { delivery: 'problem' });
    // r2 is included: its SMS was accepted but the delivery report says NOT delivered (§10A).
    expect(prob.items.map((i) => i.ref).sort()).toEqual(['SC-DIW-1000001', 'SC-DIW-1000002', 'SC-DIW-1000003']);
    const notListed = await svc.redemptions(w.admin, w.campaignId, { inList: 'false' });
    expect(notListed.items.map((i) => i.ref)).toEqual(['SC-DIW-1000002']);
    const search = await svc.redemptions(w.admin, w.campaignId, { q: '1000003' });
    expect(search.total).toBe(1);
  });

  it('HO: every amount; brand-wide dashboard incl. stock, values, UNZONED, forced off-ratio, counters', async () => {
    const w = await world();
    const list = await svc.redemptions(w.admin, w.campaignId, { limit: 2 });
    expect(list.total).toBe(3);
    expect(list.items).toHaveLength(2);
    const page2 = await svc.redemptions(w.admin, w.campaignId, { limit: 2, cursor: list.nextCursor! });
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    const all = [...list.items, ...page2.items];
    expect(all.find((i) => i.ref === 'SC-DIW-1000001')!.totalAmountPaise).toBe('992600');

    const dash = await svc.dashboard(w.admin, w.campaignId);
    expect(dash.clubs[0]).toMatchObject({ created: 8, inPool: 2, held: 2, issued: 4, revealed: 2, issuedValuePaise: '1022600', revealedValuePaise: '15000' });
    expect(dash.zones).toEqual({ unzonedRedemptions: 1, unzonedCards: 1, forcedOffRatio: 3, zoneLevelLabel: 'ZNM' });
    expect(dash.messages).toMatchObject({ failed: 2, deliveryFailed: 1, neverSent: 1, sent: 0, reportGone: 1, delivered: 1, otpFailed: 0 });
    expect(dash.messages!.waiting).toMatchObject({ approval: 3, approvalCards: 4 });
    expect(dash.messages!.link).toMatchObject({ failed: 2, deliveryFailed: 1, neverSent: 1 });
    expect(dash.redemptions).toMatchObject({ total: 3, pendingLinks: 2 });

    const zones = await svc.zones(w.admin, w.campaignId);
    expect(zones.zones).toEqual([{ zoneKey: w.ids.Z, zoneLabel: 'Person Z · E-Z', salesUsers: 3, redemptions: 2, cards: 3 }]);
    const labels = new Map(all.map((i) => [i.ref, i.zoneLabel]));
    expect(labels.get('SC-DIW-1000001')).toBe('Person Z · E-Z');
    expect(labels.get('SC-DIW-1000003')).toBe('No zone');
    expect(zones.unzoned).toEqual({ salesUsers: 2, redemptions: 1, cards: 1 });
  });

  it('§10A: "Not delivered" survives the receipt being deleted (retention); 24 h without a report is a problem everywhere', async () => {
    const w = await world();
    // Reading the list persists r2's FAILED SMS receipt onto its scratch row.
    await svc.redemptions(w.admin, w.campaignId, {});
    const sms = await prisma.scratchMessage.findFirstOrThrow({ where: { redemptionId: w.r2.id, channel: 'SMS' } });
    expect(sms).toMatchObject({ status: 'FAILED', error: 'Not delivered: Number blocked' });
    expect(sms.receiptId).not.toBeNull();
    // The shared retention job deletes the receipt…
    await prisma.messageDeliveryReceipt.delete({ where: { id: sms.receiptId! } });
    // …and it is STILL "Not delivered" on the row, the filter and the dashboard.
    const r2 = (await svc.redemptions(w.admin, w.campaignId, {})).items.find((i) => i.ref === 'SC-DIW-1000002')!;
    expect(r2.delivery!.find((d) => d.channel === 'SMS')).toMatchObject({ status: 'FAILED', error: 'Not delivered: Number blocked', deliveryFailed: true, problem: true });
    expect((await svc.redemptions(w.admin, w.campaignId, { delivery: 'problem' })).items.map((i) => i.ref)).toContain('SC-DIW-1000002');
    expect((await svc.dashboard(w.admin, w.campaignId)).messages).toMatchObject({ failed: 2, deliveryFailed: 1 });

    // r3: a newer WhatsApp link, accepted + tracked, still SENT on the receipt 25 h later ⇒ "No delivery report after 24 h".
    const rc = await prisma.messageDeliveryReceipt.create({
      data: { clientId: w.t, channel: 'WHATSAPP', crqid: randomBytes(16).toString('hex'), eventKey: 'scratch.linkResend', status: 'SENT', sentAt: new Date() },
    });
    const old = new Date(Date.now() - 25 * 3_600_000);
    // (the earlier NOT_CONFIGURED link becomes older still, so the resend is the CURRENT link)
    await prisma.scratchMessage.updateMany({ where: { redemptionId: w.r3.id }, data: { createdAt: new Date(Date.now() - 26 * 3_600_000) } });
    await prisma.scratchMessage.create({
      data: {
        clientId: w.t, campaignId: w.campaignId, redemptionId: w.r3.id, kind: 'LINK_RESEND', channel: 'WHATSAPP', status: 'SENT',
        phoneMasked: '••••0001', phoneHash: 'x', createdAt: old, sentAt: old, receiptId: rc.id, bodyVarsRef: { linkTokenHash: w.r3.linkTokenHash },
      },
    });
    const r3 = (await svc.redemptions(w.admin, w.campaignId, {})).items.find((i) => i.ref === 'SC-DIW-1000003')!;
    expect(r3.delivery![0]).toMatchObject({ channel: 'WHATSAPP', status: 'NO_REPORT', problem: true });
    expect(r3.deliveryProblem).toBe(true);
    expect((await svc.redemptions(w.admin, w.campaignId, { delivery: 'problem' })).items.map((i) => i.ref)).toContain('SC-DIW-1000003');
    const dash = await svc.dashboard(w.admin, w.campaignId);
    expect(dash.messages).toMatchObject({ noReport: 1, failed: 1 });
    expect(dash.messages!.link).toMatchObject({ noReport: 1 });
    const ex = await svc.exportRedemptions(w.admin, w.campaignId, {});
    expect(ex.items.find((i) => i.ref === 'SC-DIW-1000003')!.delivery![0]).toMatchObject({ status: 'NO_REPORT', problem: true });
  });

  it('§10A sweep (real SQL): copies FAILED receipts onto SENT rows nobody opened — never across tenants', async () => {
    const w = await world();
    const sms = await prisma.scratchMessage.findFirstOrThrow({ where: { redemptionId: w.r2.id, channel: 'SMS' } });
    const wa = await prisma.scratchMessage.findFirstOrThrow({ where: { redemptionId: w.r1.id, kind: 'LINK_RESEND', channel: 'WHATSAPP' } });
    // r1's resend points at ANOTHER tenant's receipt — make that receipt FAILED: it must NOT be copied.
    await prisma.messageDeliveryReceipt.update({ where: { id: wa.receiptId! }, data: { status: 'FAILED', failureReason: 'other tenant' } });
    const messenger = new ScratchMessengerService(prisma as unknown as PrismaService, {} as never, {} as never);
    expect(await messenger.sweepDeliveryFailures()).toBeGreaterThanOrEqual(1);
    expect(await prisma.scratchMessage.findUniqueOrThrow({ where: { id: sms.id } })).toMatchObject({ status: 'FAILED', error: 'Not delivered: Number blocked' });
    expect(await prisma.scratchMessage.findUniqueOrThrow({ where: { id: wa.id } })).toMatchObject({ status: 'SENT', error: null });
    // Idempotent: a second sweep changes nothing for this row.
    await messenger.sweepDeliveryFailures();
    expect((await prisma.scratchMessage.findUniqueOrThrow({ where: { id: sms.id } })).status).toBe('FAILED');
  });

  it('tenant isolation: another tenant sees nothing of this campaign', async () => {
    const w = await world();
    const other = await world();
    await expect(svc.redemptions(other.admin, w.campaignId, {})).rejects.toThrow(/Campaign not found/);
    await expect(svc.dashboard(other.admin, w.campaignId)).rejects.toThrow(/Campaign not found/);
    const me = await svc.me(other.admin);
    expect(me.campaigns.map((c) => c.id)).toEqual([other.campaignId]);
  });
});
