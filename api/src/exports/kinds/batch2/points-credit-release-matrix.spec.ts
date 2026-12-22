/**
 * Round-4 audit (2026-12-21) — the credit-upload / in-portal release STATE MACHINE walked end to end through the REAL
 * code: the `points-credit-upload` export kind (plan → file → pay-once check → record), `confirmReleaseReady`,
 * `voidRelease`, `assertNotPaidAgain` + `recordRelease` for in-portal credit, and `loadPriorReleases` — over one stateful
 * in-memory store (audit log, credit batches, export requests). Only the compute (the preview) is supplied by the test.
 *
 * After EVERY step the invariants are asserted on what was actually delivered (the xlsx bytes / batch rows):
 *   I1 no (outlet × field) credited twice by live deliveries; I2 none deducted twice;
 *   I3 no credit locked-but-undelivered: every live release's credited pairs are in the file / batch it delivered;
 *   I4 every refusal is loud (a people-worded ExportRefusedException / ConflictException).
 */
import * as XLSX from 'xlsx';
import { ConflictException } from '@nestjs/common';
import type { JwtPayload } from '../../../common/decorators/current-user.decorator';
import { ExportRefusedException } from '../../export-kinds';
import { PointsComputeService } from '../../../points-engine/points-compute.service';
import type { ComputePreview, ComputePreviewRow } from '../../../points-engine/points-compute.types';
import { TenantSettingsService } from '../../../tenant/tenant-settings.service';
import { POINTS_CREDIT_UPLOAD_KIND } from './points-compute.kinds';
import {
  RELEASE_ENTITY,
  assertNotPaidAgain,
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
  const t0 = Date.parse('2026-08-01T06:00:00Z');
  const prisma = {
    audit,
    batches,
    requests,
    reversals,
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
    client: { findUnique: async () => ({ features: {}, status: 'ACTIVE' }) },
    programSetting: { findUnique: async () => null },
    salesImportApply: { findFirst: async () => null },
    salesMonthStatus: { findUnique: async () => null },
    $executeRaw: async () => 0,
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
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
    sourceKey: key, payoutKey: 'pp', filter: { program: null, kpiCode: null }, ...over,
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

  /** In-portal credit (the commit's guard + record), a batch holding the positive rows. */
  async commit(preview: ComputePreview, status: 'PENDING_CONFIRM' | 'CONFIRMED' = 'PENDING_CONFIRM'): Promise<Row> {
    const refuse = (m: string) => new ConflictException(m);
    await assertNotPaidAgain(this.db as never, ADMIN, preview, 'directCredit', refuse, { lockHeld: true });
    const rows = PointsComputeService.mapPreviewToUploadRows(preview).filter((r) => r.amount > 0).map((r) => ({ outletId: r.outletId, fieldId: r.fieldId, amount: r.amount }));
    const b = { id: `b${this.db.batches.length + 1}`, batchCode: `CB-${this.db.batches.length + 1}`, clientId: 'bajaj', period: PERIOD, sourceKind: 'POINTS_ENGINE', sourceKey: preview.sourceKey, status, rows, uploadedBy: 'u1', createdAt: new Date() };
    this.db.batches.push(b);
    await recordRelease(this.db as never, ADMIN, preview, 'directCredit', { batchId: b.id, batchCode: b.batchCode });
    this.deliveries.set(b.id, { by: b.id, credits: new Map(rows.map((r) => [`${r.outletId}\t${r.fieldId}`, r.amount])), deductions: new Map() });
    return b;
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
      const recCredits = [...p.paid].filter((x) => !p.deducted?.has(x) || p.amounts?.has(x));
      for (const x of recCredits) expect(first?.credits.has(x) ?? false).toBe(true);
      for (const x of p.deducted ?? []) expect(first?.deductions.has(x) ?? false).toBe(true);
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
  expect(e instanceof ExportRefusedException || e instanceof ConflictException).toBe(true);
  const msg = (e as Error).message;
  expect(msg.length).toBeGreaterThan(40);
  expect(msg).toMatch(re);
}

const TIMEOUT = 60_000;

describe('credit release state machine — real helpers, invariants after every step (round-4 audit)', () => {
  it('A. full file WITH deductions → re-download → worker retry → a changed run refused → void → re-run', async () => {
    const w = new World();
    const R1 = run('S1', [pts('A', 100), pts('B', -20)]);
    const f1 = await w.download(R1);
    expect([...f1.credits]).toEqual([[P('A'), 100]]);
    expect([...f1.deductions]).toEqual([[P('B'), 20]]);
    expect(w.releases().map((r) => (r.metadata as Row).key)).toEqual(['S1']);
    await w.assertInvariants();

    // identical re-download (probe2 CRITICAL #1: was refused) — same content, no second release
    expect(await w.download(R1)).toEqual({ ...f1, by: expect.any(String) });
    expect(w.releases()).toHaveLength(1);
    await w.assertInvariants();

    // worker retry of a still-PENDING build on the SAME request
    const q = w.newRequest();
    const first = await w.build(R1, q, { ready: false });
    const retry = await w.build(R1, q);
    expect(retry).toEqual(first);
    expect(w.releases()).toHaveLength(1);
    await w.assertInvariants();

    // a changed run (C new) → refused loudly (credits changed since the file)
    await refused(w.download(run('S2', [pts('A', 100), pts('B', -20), pts('C', 5)])), /credits changed since the credit-upload file/);
    await w.assertInvariants();

    // void the file (not used) → the changed run's full file goes out normally
    await w.voidRelease('S1');
    const f2 = await w.download(run('S2', [pts('A', 100), pts('B', -20), pts('C', 5)]));
    expect([...f2.credits].sort()).toEqual([[P('A'), 100], [P('C'), 5]]);
    expect([...f2.deductions]).toEqual([[P('B'), 20]]);
    await w.assertInvariants();
  }, TIMEOUT);

  it('A2. full file WITHOUT deductions → re-download ok → a different run is refused by the standard pay-once message', async () => {
    const w = new World();
    const R = run('S1', [pts('A', 100)]);
    await w.download(R);
    await w.download(R);
    expect(w.releases()).toHaveLength(1);
    await refused(w.download(run('S2', [pts('A', 120)])), /has already been paid by the credit-upload file/);
    await w.assertInvariants();
  }, TIMEOUT);

  it('B. switch OFF file → ON: deductions-only → re-download / retry → nothing left / changed deduction refused → void OFF file → #excl full file → re-download / retry', async () => {
    const w = new World();
    const off = run('K_off', [pts('A', 100), pts('B', -20)], { deductionsNotExportable: true });
    const f0 = await w.download(off);
    expect([...f0.credits]).toEqual([[P('A'), 100]]);
    expect(f0.deductions.size).toBe(0);
    await w.assertInvariants();

    const on = run('K_on', [pts('A', 100), pts('B', -20)]);
    const d1 = await w.download(on);
    expect(d1.credits.size).toBe(0);
    expect([...d1.deductions]).toEqual([[P('B'), 20]]);
    await w.assertInvariants();
    // re-download + retry of the deductions-only file reproduce it
    expect(await w.download(on)).toEqual({ ...d1, by: expect.any(String) });
    const q = w.newRequest();
    await w.build(on, q, { ready: false });
    expect(await w.build(on, q)).toEqual({ ...d1, by: q });
    expect(w.releases().map((r) => (r.metadata as Row).key)).toEqual(['K_off', 'K_on#deductions']);
    await w.assertInvariants();

    // another run with the same deduction: nothing left; with a CHANGED deduction amount: refused (round 4 #3)
    await refused(w.download(run('K_on2', [pts('A', 100), pts('B', -20)])), /^Nothing left to deduct for Jul 2026/);
    await refused(w.download(run('K_on3', [pts('A', 100), pts('B', -30)])), /deductions changed since an earlier credit-upload file \(B deducted 20/);
    await w.assertInvariants();

    // the OFF file was not used → void it; the ON run's full file credits A and leaves out B (already deducted)
    await w.voidRelease('K_off');
    const e1 = await w.download(on);
    expect([...e1.credits]).toEqual([[P('A'), 100]]);
    expect(e1.deductions.size).toBe(0);
    const keys = w.releases().map((r) => (r.metadata as Row).key as string);
    expect(keys[2]).toMatch(/^K_on#excl:[0-9a-f]{16}$/);
    await w.assertInvariants();
    // probe CRITICAL #2: re-download / retry of the #excl file reproduce the FULL #excl file (never the deductions file)
    expect(await w.download(on)).toEqual({ ...e1, by: expect.any(String) });
    const q2 = w.newRequest();
    await w.build(on, q2, { ready: false });
    expect(await w.build(on, q2)).toEqual({ ...e1, by: q2 });
    expect(w.releases()).toHaveLength(3);
    await w.assertInvariants();
  }, TIMEOUT);

  it('C. in-portal batch: pending → credit file refused; confirmed → deductions-only; changed credits refused; void of the deductions file then a full re-run', async () => {
    const w = new World();
    const R1 = run('S1', [pts('A', 100), pts('D', 50), pts('B', -20)]);
    const b = await w.commit(R1);
    await w.assertInvariants();
    await refused(w.download(R1), /confirm it in Credits & Payouts/);
    b.status = 'CONFIRMED';
    const d = await w.download(R1);
    expect(d.credits.size).toBe(0);
    expect([...d.deductions]).toEqual([[P('B'), 20]]);
    await w.assertInvariants();
    // re-download reproduces; an idempotent re-commit of the same run is not locked by its deductions file
    expect(await w.download(R1)).toEqual({ ...d, by: expect.any(String) });
    await expect(assertNotPaidAgain(w.db as never, ADMIN, R1, 'directCredit', (m) => new ConflictException(m))).resolves.toBeUndefined();
    // the audit's scenario: credits changed (C new, D now only a deduction) → refused, never a file dropping C
    await refused(w.download(run('S2', [pts('A', 100), pts('C', 20), pts('D', -5)])), /credits changed since credit batch CB-1/);
    await w.assertInvariants();

    // the batch is reversed in FULL (credits taken back) → the credits are undelivered: the same run's credit file is now
    // the full file WITHOUT the deduction its deductions-only file released (probe: never the deductions file again)
    for (const r of b.rows as Array<{ outletId: string; fieldId: string; amount: number }>) {
      w.db.reversals.push({ clientId: 'bajaj', batchId: b.id, outletId: r.outletId, fieldId: r.fieldId, status: 'APPROVED', approvedPaise: BigInt(r.amount), shortfallPaise: 0n });
    }
    w.deliveries.delete(b.id as string);
    const e = await w.download(R1);
    expect([...e.credits].sort()).toEqual([[P('A'), 100], [P('D'), 50]]);
    expect(e.deductions.size).toBe(0);
    await w.assertInvariants();
    // re-download and a worker retry of that #excl file reproduce it (never the deductions-only file)
    expect(await w.download(R1)).toEqual({ ...e, by: expect.any(String) });
    const q = w.newRequest();
    await w.build(R1, q, { ready: false });
    expect(await w.build(R1, q)).toEqual({ ...e, by: q });
    await w.assertInvariants();
    // an in-portal re-credit of the same run is refused now (the period's credits are in the #excl file)
    await refused(w.commit(R1), /has already been paid by the credit-upload file/);
  }, TIMEOUT);

  it('D. void the deductions-only file → the same run gets a new deductions-only file; a void is refused once its deduction is uploaded', async () => {
    const w = new World();
    const off = run('K_off', [pts('A', 100), pts('B', -20)], { deductionsNotExportable: true });
    await w.download(off);
    const on = run('K_on', [pts('A', 100), pts('B', -20)]);
    await w.download(on);
    await w.voidRelease('K_on#deductions');
    const d2 = await w.download(on);
    expect([...d2.deductions]).toEqual([[P('B'), 20]]);
    await w.assertInvariants();
    // the deduction file gets uploaded (a batch with the negative row) → its release can no longer be voided
    w.db.batches.push({ id: 'up1', batchCode: 'CB-UP', clientId: 'bajaj', period: PERIOD, sourceKind: null, sourceKey: null, status: 'CONFIRMED', rows: [{ outletId: 'B', fieldId: 'f9', amount: -20 }], uploadedBy: 'u1', createdAt: new Date() });
    await expect(w.voidRelease('K_on#deductions')).rejects.toThrow(/This file looks uploaded — batch CB-UP/);
  }, TIMEOUT);
});
