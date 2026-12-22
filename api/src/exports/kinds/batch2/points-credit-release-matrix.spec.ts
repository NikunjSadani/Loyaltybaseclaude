/**
 * "One credit file per month" (owner decision 2026-12-22) — the credit-upload / in-portal release STATE MACHINE walked end
 * to end through the REAL code: the `points-credit-upload` export kind (refusals → pay-once check → record → file),
 * `confirmReleaseReady`, `voidRelease`, `assertNotPaidAgain` + `recordRelease` (the in-portal commit's guard + record, with
 * the commit's own deduction refusal and createBatch's sourceKey idempotency), and `loadPriorReleases` — over one stateful
 * in-memory store (audit log, credit batches, reversals, export requests; `$transaction` rolls back on a throw). Only the
 * compute (the preview) is supplied by the test.
 *
 * After EVERY step the invariants are asserted on what was actually delivered (the xlsx bytes / batch rows):
 *   I1 no (outlet × field) credited twice by live deliveries; I2 none deducted twice;
 *   I3 nothing locked-but-undelivered: every live release's pairs are in the file / batch it delivered (all requests of
 *      one release delivered the same content);
 *   I4 every refusal is loud (a people-worded ExportRefusedException / ConflictException / BadRequestException).
 * The audit-5 attack sequences (X1–X8b) that broke the follow-up-file design are replayed at the end.
 */
import * as XLSX from 'xlsx';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { JwtPayload } from '../../../common/decorators/current-user.decorator';
import { ExportRefusedException } from '../../export-kinds';
import { PointsComputeService, isDeductionRow } from '../../../points-engine/points-compute.service';
import type { ComputePreview, ComputePreviewRow } from '../../../points-engine/points-compute.types';
import { TenantSettingsService } from '../../../tenant/tenant-settings.service';
import { POINTS_CREDIT_UPLOAD_KIND } from './points-compute.kinds';
import {
  RELEASE_ENTITY,
  assertNotPaidAgain,
  inPortalDeductionsMessage,
  loadPriorReleases,
  recordRelease,
  voidRelease,
} from '../../../points-engine/points-compute-releases';
import { ctxFor, renderKind } from './parity.support-spec';

const ADMIN = { sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'A' } as JwtPayload;
const GIFSY = { ...ADMIN, sub: 'g1', role: 'GIFSY_ADMIN' } as JwtPayload;
const PERIOD = '2026-07';
const FIELD = 'f0';
const FIELD_NAME = 'Monthly Points';
const P = (o: string) => `${o}\t${FIELD}`;

// ─── a stateful in-memory store (the subset of Prisma the release code uses) ─────────────────────────────────────────
type Row = Record<string, unknown>;
function matches(row: Row, where: Row | undefined): boolean {
  for (const [k, cond] of Object.entries(where ?? {})) {
    const v = row[k];
    if (k === 'metadata' && cond && typeof cond === 'object' && 'path' in (cond as Row)) {
      const c = cond as { path: string[]; equals: unknown };
      if (((row.metadata ?? {}) as Row)[c.path[0]] !== c.equals) return false;
      continue;
    }
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Row;
      if ('in' in c && !(c.in as unknown[]).includes(v)) return false;
      if ('not' in c && v === c.not) return false;
      continue;
    }
    if (v !== cond) return false;
  }
  return true;
}
function store() {
  let n = 0;
  const id = (p: string) => `${p}${++n}`;
  const audit: Row[] = [];
  const batches: Row[] = [];
  const requests: Row[] = [];
  const reversals: Row[] = [];
  const wallet: Row[] = [];
  const t0 = Date.parse('2026-08-01T06:00:00Z');
  const prisma = {
    audit,
    batches,
    requests,
    reversals,
    wallet,
    // Upload deductions + their give-backs, as the wallet records them (round 7: void / warnings read wallet truth).
    walletTransaction: {
      findMany: async (a: { where: { referenceId?: { in: string[] }; reversedCreditTxId?: { in: string[] } } }) =>
        wallet.filter((w) =>
          a.where.reversedCreditTxId
            ? w.transactionType === 'CREDIT_REVERSAL' && a.where.reversedCreditTxId.in.includes(w.reversedCreditTxId as string)
            : w.transactionType === 'DEBIT_ADJUSTMENT' && (a.where.referenceId?.in ?? []).includes(w.referenceId as string),
        ),
    },
    auditLog: {
      findMany: async (a: { where?: Row }) => audit.filter((r) => matches(r, a.where)),
      findFirst: async (a: { where?: Row }) => audit.find((r) => matches(r, a.where)) ?? null,
      create: async (a: { data: Row }) => {
        const r = { id: id('al'), createdAt: new Date(t0 + n * 1000), ...a.data };
        audit.push(r);
        return r;
      },
    },
    creditBatch: { findMany: async (a: { where?: Row }) => batches.filter((r) => matches(r, a.where)) },
    creditReversal: { findMany: async (a: { where?: Row }) => reversals.filter((r) => matches(r, a.where)) },
    user: { findMany: async () => [{ id: 'u1', name: 'Asha', role: 'CLIENT_ADMIN' }] },
    exportRequest: {
      findMany: async (a: { where?: Row }) => requests.filter((r) => matches(r, a.where)),
      findFirst: async (a: { where?: Row }) => requests.find((r) => matches(r, a.where)) ?? null,
      updateMany: async (a: { where?: Row; data: Row }) => {
        const hit = requests.filter((r) => matches(r, a.where));
        for (const r of hit) Object.assign(r, a.data);
        return { count: hit.length };
      },
    },
    client: { findUnique: async () => ({ features: {}, status: 'ACTIVE', internalName: 'Bajaj' }) },
    programSetting: { findUnique: async () => null },
    salesImportApply: { findFirst: async () => null },
    salesMonthStatus: { findUnique: async () => null },
    $executeRaw: async () => 0,
    // A transaction rolls back on a throw (audit-5 harness gap): every array is restored to its state before it.
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      // (the SAME row objects are kept — callers hold references — and their fields are restored)
      const snap = [audit, batches, requests, reversals].map((arr) => arr.map((r) => [r, { ...r }] as const));
      try {
        return await fn(prisma);
      } catch (e) {
        [audit, batches, requests, reversals].forEach((arr, i) => {
          arr.splice(0, arr.length, ...snap[i].map(([ref, copy]) => {
            for (const k of Object.keys(ref)) delete (ref as Row)[k];
            return Object.assign(ref, copy);
          }));
        });
        throw e;
      }
    },
  };
  return prisma;
}
type Store = ReturnType<typeof store>;

// ─── runs ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const pts = (code: string, points: number): ComputePreviewRow => ({
  outletCode: code, kpiCode: 'VOL', status: 'OK', awardType: 'POINTS', fieldId: FIELD, fieldName: FIELD_NAME, points,
  ...(points < 0 ? { returns: 'DEDUCTION' as const } : {}),
});
function run(key: string, rows: ComputePreviewRow[], over: Partial<ComputePreview> = {}): ComputePreview {
  return {
    clientId: 'bajaj', period: PERIOD, counts: { total: rows.length, ok: rows.length, skip: 0, error: 0, noRule: 0 },
    totalPoints: 0, totalPayoutRupees: 0, rows, engineDisabled: false, directCreditEnabled: true, ruleVersionsUsed: [],
    sourceKey: key, payoutKey: 'pp', filter: { program: null, kpiCode: null }, allowNegativeRatePoints: true, ...over,
  };
}

// ─── what was delivered (the ledger the invariants read) ─────────────────────────────────────────────────────────────
interface Delivery { by: string; credits: Map<string, number>; deductions: Map<string, number> }
class World {
  db: Store = store();
  deliveries = new Map<string, Delivery>(); // requestId / batch id → content
  private q = 0;

  private ctx(preview: ComputePreview, requestId: string) {
    const compute = { previewCompute: jest.fn().mockResolvedValue(preview), refreshImportedMonths: jest.fn().mockResolvedValue(undefined) };
    const settings = { getPointsEngineFlagsUncached: jest.fn().mockResolvedValue({ enabled: true }) };
    return { ...ctxFor(ADMIN, this.db, [[PointsComputeService, compute], [TenantSettingsService, settings]]), requestId, claimToken: 'tok' };
  }

  newRequest(): string {
    const id = `req${++this.q}`;
    this.db.requests.push({ id, clientId: 'bajaj', kind: 'points-credit-upload', status: 'RUNNING', claimToken: 'tok', params: { period: PERIOD }, createdAt: new Date(), startedAt: new Date(), heartbeatAt: new Date() });
    return id;
  }

  /** One build attempt of the credit file on request `requestId` (READY afterwards unless `ready: false`). */
  async build(preview: ComputePreview, requestId: string, opts: { ready?: boolean } = {}): Promise<Delivery> {
    const ctx = this.ctx(preview, requestId);
    const { buffer } = await renderKind(POINTS_CREDIT_UPLOAD_KIND, ctx, { period: PERIOD });
    const d = parse(buffer, requestId);
    this.deliveries.set(requestId, d);
    if (opts.ready !== false) {
      const r = this.db.requests.find((x) => x.id === requestId)!;
      r.status = 'READY';
      await POINTS_CREDIT_UPLOAD_KIND.onReady!(ctx, { period: PERIOD, program: null, kpiCode: null });
    }
    return d;
  }

  /** A download = a NEW request built once. */
  download(preview: ComputePreview, opts: { ready?: boolean } = {}) {
    return this.build(preview, this.newRequest(), opts);
  }

  /**
   * In-portal credit, in the commit's own order: the deduction refusal (commitCompute) → the early pay-once check →
   * createBatch's sourceKey idempotency (the identical run returns its batch, nothing new) → the lock-held guard + record.
   */
  async commit(preview: ComputePreview, status: 'PENDING_CONFIRM' | 'CONFIRMED' = 'PENDING_CONFIRM'): Promise<Row> {
    const ded = preview.rows.filter(isDeductionRow);
    if (ded.length) throw new BadRequestException(inPortalDeductionsMessage(preview.period, ded.map((r) => [r.outletCode, r.points as number])));
    const refuse = (m: string) => new ConflictException(m);
    await assertNotPaidAgain(this.db as never, ADMIN, preview, 'directCredit', refuse);
    const existing = this.db.batches.find((x) => x.sourceKey === preview.sourceKey);
    if (existing) return existing;
    return (await this.db.$transaction(async () => {
      await assertNotPaidAgain(this.db as never, ADMIN, preview, 'directCredit', refuse, { lockHeld: true });
      const rows = PointsComputeService.mapPreviewToUploadRows(preview).filter((r) => r.amount > 0).map((r) => ({ outletId: r.outletId, fieldId: r.fieldId, amount: r.amount }));
      const b = { id: `b${this.db.batches.length + 1}`, batchCode: `CB-${this.db.batches.length + 1}`, clientId: 'bajaj', period: PERIOD, sourceKind: 'POINTS_ENGINE', sourceKey: preview.sourceKey, status, rows, uploadedBy: 'u1', createdAt: new Date() };
      this.db.batches.push(b);
      await recordRelease(this.db as never, ADMIN, preview, 'directCredit', { batchId: b.id, batchCode: b.batchCode });
      this.deliveries.set(b.id, { by: b.id, credits: new Map(rows.map((r) => [`${r.outletId}\t${r.fieldId}`, r.amount])), deductions: new Map() });
      return b;
    })) as Row;
  }

  /** Reverse a batch IN FULL (approved reversals of every row) — its credits are taken back. */
  reverseInFull(b: Row) {
    for (const r of b.rows as Array<{ outletId: string; fieldId: string; amount: number }>) {
      this.db.reversals.push({ clientId: 'bajaj', batchId: b.id, outletId: r.outletId, fieldId: r.fieldId, status: 'APPROVED', approvedPaise: BigInt(r.amount), shortfallPaise: 0n });
    }
    b.status = 'CONFIRMED';
    this.deliveries.delete(b.id as string);
  }

  async voidRelease(key: string) {
    const voided = new Set(this.db.audit.filter((r) => r.entityType === 'POINTS_ENGINE_RELEASE_VOID').map((r) => r.entityId));
    const rec = [...this.db.audit].reverse().find((r) => r.entityType === RELEASE_ENTITY && (r.metadata as Row).key === key && !voided.has(r.id))!;
    await voidRelease((fn) => fn(this.db as never), GIFSY, rec.id as string, 'not used for payment — test');
    // a voided file was not used: its deliveries leave the ledger
    for (const reqId of this.requestsOf(rec.id as string)) this.deliveries.delete(reqId);
  }

  private requestsOf(releaseId: string): string[] {
    const own = (this.db.audit.find((r) => r.id === releaseId)!.metadata as Row).exportRequestId as string | undefined;
    const links = this.db.audit.filter((r) => r.entityType === 'POINTS_ENGINE_RELEASE_REDOWNLOAD' && r.entityId === releaseId).map((r) => (r.metadata as Row).exportRequestId as string);
    return [...(own ? [own] : []), ...links];
  }

  releases() {
    return this.db.audit.filter((r) => r.entityType === RELEASE_ENTITY);
  }

  /** I1–I3 over the live releases and what they delivered. */
  async assertInvariants() {
    const priors = await loadPriorReleases(this.db as never, 'bajaj', PERIOD, ADMIN);
    const live = priors.filter((p) => p.state === 'LIVE' || p.state === 'PENDING');
    const credited = new Map<string, number>();
    const deducted = new Map<string, number>();
    for (const p of live) {
      const content: Delivery[] = p.route === 'directCredit' ? [this.deliveries.get(p.id.startsWith('batch:') ? p.id.slice(6) : this.db.audit.find((r) => r.id === p.id)?.metadata ? ((this.db.audit.find((r) => r.id === p.id)!.metadata as Row).batchId as string) : '')!].filter(Boolean)
        : this.requestsOf(p.id).map((q) => this.deliveries.get(q)!).filter(Boolean);
      // every request of one release delivered the SAME content (identical re-download / retry)
      for (const c of content.slice(1)) {
        expect([...c.credits]).toEqual([...content[0].credits]);
        expect([...c.deductions]).toEqual([...content[0].deductions]);
      }
      const first = content[0];
      // I3: the credits the release recorded were delivered
      for (const x of p.paid) {
        const delivered = (first?.credits.has(x) ?? false) || (first?.deductions.has(x) ?? false);
        expect([x, delivered]).toEqual([x, true]);
      }
      for (const x of p.deducted ?? []) expect([x, first?.deductions.has(x) ?? false]).toEqual([x, true]);
      if (!first) continue;
      for (const x of first.credits.keys()) credited.set(x, (credited.get(x) ?? 0) + 1);
      for (const x of first.deductions.keys()) deducted.set(x, (deducted.get(x) ?? 0) + 1);
    }
    for (const [x, c] of credited) expect([x, c]).toEqual([x, 1]); // I1
    for (const [x, c] of deducted) expect([x, c]).toEqual([x, 1]); // I2
  }
}

function parse(buffer: Buffer, by: string): Delivery {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const aoa = XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' }) as (string | number)[][];
  const col = aoa[1].indexOf(FIELD_NAME);
  const d: Delivery = { by, credits: new Map(), deductions: new Map() };
  if (col < 0) return d;
  for (const r of aoa.slice(2)) {
    const v = r[col];
    if (typeof v !== 'number' || v === 0) continue;
    (v > 0 ? d.credits : d.deductions).set(P(String(r[0])), Math.abs(v));
  }
  return d;
}

/** I4: a refusal is loud — the right type and a sentence of plain words. */
async function refused(p: Promise<unknown>, re: RegExp) {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeTruthy();
  expect(e instanceof ExportRefusedException || e instanceof ConflictException || e instanceof BadRequestException).toBe(true);
  const msg = (e as Error).message;
  expect(msg.length).toBeGreaterThan(40);
  expect(msg).toMatch(re);
}

const TIMEOUT = 60_000;

describe('one credit file per month — the release state machine through the real helpers', () => {
  it.each([
    ['without deductions', [pts('A', 100), pts('D', 50)]],
    ['with deductions (credits + deductions in ONE file)', [pts('A', 100), pts('B', -20)]],
  ])('S1 full file %s → re-download → worker retry → changed run refused (names the changes) → void → new full file', async (_l, rows) => {
    const w = new World();
    const R1 = run('S1', rows as ComputePreviewRow[]);
    const f1 = await w.download(R1);
    expect(f1.credits.size + f1.deductions.size).toBe(2);
    expect(w.releases().map((r) => (r.metadata as Row).key)).toEqual(['S1']);
    await w.assertInvariants();
    // identical re-download: linked to the same release, same content
    expect(await w.download(R1)).toEqual({ ...f1, by: expect.any(String) });
    // worker retry of a still-PENDING build on the same request
    const q = w.newRequest();
    const first = await w.build(R1, q, { ready: false });
    expect(await w.build(R1, q)).toEqual(first);
    expect(w.releases()).toHaveLength(1);
    await w.assertInvariants();
    // a changed run → refused, every changed pair named (both directions)
    const R2 = run('S2', [pts('A', 120), pts('C', -5)]);
    const gone = (rows as ComputePreviewRow[]).find((r) => r.outletCode !== 'A')!;
    const was = gone.points! < 0 ? `−${Math.abs(gone.points!)}` : String(gone.points);
    const changes = ['A (100 → 120)', `${gone.outletCode} (${was} → removed)`, 'C (new −5)'].sort().join(', ');
    await refused(w.download(R2), new RegExp(`Changed since: ${changes.replace(/[()]/g, '\\$&')}\\. Void the unused credit-upload file`));
    await w.assertInvariants();
    // void (unused) → the changed run's full file goes out
    await w.voidRelease('S1');
    const f2 = await w.download(R2);
    expect([...f2.credits]).toEqual([[P('A'), 120]]);
    expect([...f2.deductions]).toEqual([[P('C'), 5]]);
    await w.assertInvariants();
  }, TIMEOUT);

  it('S2 in-portal batch (no deductions) → idempotent re-commit → credit file refused while the batch is live → reversed in full → new file allowed', async () => {
    const w = new World();
    const R1 = run('S1', [pts('A', 100), pts('D', 50)]);
    const b = await w.commit(R1);
    expect(await w.commit(R1)).toBe(b); // createBatch's sourceKey idempotency — no second batch / release
    expect(w.db.batches).toHaveLength(1);
    await w.assertInvariants();
    await refused(w.download(R1), /has already been paid by credit batch CB-1|points were already released by credit batch CB-1/);
    b.status = 'CONFIRMED';
    await refused(w.download(run('S2', [pts('A', 100), pts('D', 50), pts('B', -20)])), /points were already released by credit batch CB-1 .*Changed since: B \(new −20\)\. Reverse that batch in full/);
    await w.assertInvariants();
    w.reverseInFull(b);
    const f = await w.download(run('S2', [pts('A', 100), pts('D', 50), pts('B', -20)]));
    expect([...f.credits].sort()).toEqual([[P('A'), 100], [P('D'), 50]]);
    expect([...f.deductions]).toEqual([[P('B'), 20]]);
    await w.assertInvariants();
  }, TIMEOUT);

  it('S3 a run with deductions → in-portal credit refused (nothing created); the credit file carries the whole month', async () => {
    const w = new World();
    const R = run('S1', [pts('A', 100), pts('C', -20)]);
    await refused(w.commit(R), /^Jul 2026 has 1 deduction \(e\.g\. C −20\)\. In-portal credit can't deduct — download the credit file instead\.$/);
    expect(w.db.batches).toHaveLength(0);
    expect(w.releases()).toHaveLength(0);
    const f = await w.download(R);
    expect([...f.credits]).toEqual([[P('A'), 100]]);
    expect([...f.deductions]).toEqual([[P('C'), 20]]);
    await w.assertInvariants();
  }, TIMEOUT);

  it('S4 deductions while the client\'s upload switch is OFF → the file is refused (never a file that drops them); nothing recorded', async () => {
    const w = new World();
    const R = run('S1', [pts('A', 100), pts('C', -20)], { deductionsNotExportable: true, deductions: { rows: 1, outlets: 1, points: 20, netPoints: 80 } });
    await refused(w.download(R), /^Turn on credit-upload deductions for Bajaj \(Gifsy console → Clients → Bajaj → Credits upload deductions\), or this 1 deduction would be lost\.$/);
    expect(w.releases()).toHaveLength(0);
    await w.assertInvariants();
  }, TIMEOUT);
});

describe('audit-5 attack sequences (X1–X8b) on the follow-up design — each is now refused or correct', () => {
  it('X1 / X2: switch OFF with deductions → refused; switch ON → one full file; a corrected run (B turned positive) is refused, naming B', async () => {
    const w = new World();
    await refused(w.download(run('K_off', [pts('A', 100), pts('B', -20)], { deductionsNotExportable: true, deductions: { rows: 1, outlets: 1, points: 20, netPoints: 80 } })), /would be lost/);
    const on = run('K_on', [pts('A', 100), pts('B', -20)]);
    await w.download(on);
    await refused(w.download(run('S3', [pts('A', 100), pts('B', 10)])), /Changed since: B \(−20 → 10\)/);
    await w.assertInvariants();
    // void + corrected run → B is +10 exactly once, never also −20
    await w.voidRelease('K_on');
    const f = await w.download(run('S3', [pts('A', 100), pts('B', 10)]));
    expect([...f.credits].sort()).toEqual([[P('A'), 100], [P('B'), 10]]);
    expect(f.deductions.size).toBe(0);
    await w.assertInvariants();
  }, TIMEOUT);

  it('X3: in-portal for a run with deductions is refused; its file goes out; a corrected run is refused', async () => {
    const w = new World();
    const R1 = run('S1', [pts('A', 100), pts('B', -20)]);
    await refused(w.commit(R1), /In-portal credit can't deduct/);
    await w.download(R1);
    await refused(w.download(run('S3', [pts('A', 100), pts('B', 10)])), /Changed since: B \(−20 → 10\)/);
    await w.assertInvariants();
  }, TIMEOUT);

  it('X4: a file of run 1, then in-portal credit of run 2 → refused', async () => {
    const w = new World();
    await w.download(run('S1', [pts('A', 100), pts('B', -20)]));
    await refused(w.commit(run('S2', [pts('A', 100)])), /points were already released by the credit-upload file .*Changed since: B \(−20 → removed\)/);
    await w.assertInvariants();
  }, TIMEOUT);

  it('X5: void of a full file after it was uploaded (credit or deduction row in a batch) → refused', async () => {
    const w = new World();
    await w.download(run('S1', [pts('A', 100), pts('B', -20)]));
    w.db.batches.push({ id: 'up', batchCode: 'CB-UP', clientId: 'bajaj', period: PERIOD, sourceKind: null, sourceKey: null, status: 'PENDING_CONFIRM', rows: [{ outletId: 'B', fieldId: 'f0', amount: -20 }], uploadedBy: 'u1', createdAt: new Date() });
    await expect(w.voidRelease('S1')).rejects.toThrow(/looks uploaded/);
    await w.assertInvariants();
  }, TIMEOUT);

  it('X5b (round 7): the file uploaded and CONFIRMED (credit A + deduction B applied by the wallet) → void refused; after A reversed in full + B undone → allowed', async () => {
    const w = new World();
    await w.download(run('S1', [pts('A', 100), pts('B', -20)]));
    w.db.batches.push({ id: 'up', batchCode: 'CB-UP', clientId: 'bajaj', period: PERIOD, sourceKind: null, sourceKey: null, status: 'CONFIRMED', rows: [{ outletId: 'A', fieldId: 'f0', amount: 100 }, { outletId: 'B', fieldId: 'f0', amount: -20 }], uploadedBy: 'u1', createdAt: new Date() });
    w.db.wallet.push({ id: 'wd1', transactionType: 'DEBIT_ADJUSTMENT', referenceType: 'CREDIT_BATCH', referenceId: 'up', points: -20, metadata: { kind: 'UPLOAD_DEDUCTION', outletCode: 'B', fieldId: 'f0' } });
    await expect(w.voidRelease('S1')).rejects.toThrow(/looks uploaded — batch CB-UP/);
    w.db.reversals.push({ clientId: 'bajaj', batchId: 'up', outletId: 'A', fieldId: 'f0', status: 'APPROVED', approvedPaise: 100n, shortfallPaise: 0n });
    await expect(w.voidRelease('S1')).rejects.toThrow(/looks uploaded — batch CB-UP/); // B still deducted
    w.db.wallet.push({ id: 'gb1', transactionType: 'CREDIT_REVERSAL', reversedCreditTxId: 'wd1', points: 20 });
    await expect(w.voidRelease('S1')).resolves.toBeUndefined();
    await w.assertInvariants();
  }, TIMEOUT);

  it('X6: a PARTLY reversed batch still holds the month → the file is refused (no partial follow-up)', async () => {
    const w = new World();
    const R1 = run('S1', [pts('A', 100), pts('D', 50)]);
    const b = await w.commit(R1);
    b.status = 'PARTIALLY_REVERSED';
    w.db.reversals.push({ clientId: 'bajaj', batchId: b.id, outletId: 'A', fieldId: 'f0', status: 'APPROVED', approvedPaise: 100n, shortfallPaise: 0n });
    await refused(w.download(R1), /already/);
    await w.assertInvariants();
  }, TIMEOUT);

  it('X7: batch credited A; a new run with only B −20 (A gone) → refused, naming A removed and B new', async () => {
    const w = new World();
    const b = await w.commit(run('S1', [pts('A', 100)]));
    b.status = 'CONFIRMED';
    await refused(w.download(run('S2', [pts('B', -20)])), /Changed since: A \(100 → removed\), B \(new −20\)/);
    await w.assertInvariants();
  }, TIMEOUT);

  it('X8b: batch credited A + D; corrected run drops A and adds deduction C → refused (never a file dropping A silently)', async () => {
    const w = new World();
    const b = await w.commit(run('S1', [pts('A', 100), pts('D', 40)]));
    b.status = 'CONFIRMED';
    await refused(w.download(run('S2', [pts('D', 40), pts('C', -15)])), /Changed since: A \(100 → removed\), C \(new −15\)/);
    await w.assertInvariants();
  }, TIMEOUT);
});
