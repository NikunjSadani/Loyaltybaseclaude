// Notification OUTBOX (incident 2026-12-23): durable, idempotent, bounded-concurrency drain of per-recipient fan-outs.
// Run: npx jest src/notifications/notification-outbox.service.spec.ts
import {
  classifyOutcome,
  INTERRUPTED_REASON,
  NotificationOutboxService,
  OUTBOX_STRANDED_MIN,
  type OutboxRowInput,
} from './notification-outbox.service';
import type { ChannelsOutcome } from './notifications.service';

type Row = {
  id: string;
  clientId: string;
  sourceType: string;
  sourceId: string;
  kind: string;
  dedupeKey: string;
  recipientLabel: string | null;
  recipientPhone: string | null;
  payload: unknown;
  status: string;
  attempts: number;
  outcome: unknown;
  failureReason: string | null;
  claimedAt: Date | null;
  processedAt: Date | null;
  createdAt: Date;
};

/** A tiny in-memory notification_outbox with the semantics the service relies on (guarded updateMany, unique key). */
function fakeDb() {
  const rows: Row[] = [];
  let seq = 0;
  const match = (r: Row, w: Record<string, any> = {}) =>
    Object.entries(w).every(([k, v]) => {
      const val = (r as any)[k];
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('in' in v) return (v.in as unknown[]).includes(val);
        if ('lt' in v) return val instanceof Date && val < v.lt;
      }
      return val === v;
    });
  const apply = (r: Row, data: Record<string, any>) => {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && 'increment' in v) (r as any)[k] += v.increment;
      else (r as any)[k] = v;
    }
  };
  const notificationOutbox = {
    createMany: jest.fn(async ({ data, skipDuplicates }: { data: any[]; skipDuplicates?: boolean }) => {
      let count = 0;
      for (const d of data) {
        const dup = rows.some((r) => r.sourceType === d.sourceType && r.sourceId === d.sourceId && r.kind === d.kind && r.dedupeKey === d.dedupeKey);
        if (dup) {
          if (!skipDuplicates) throw new Error('P2002');
          continue;
        }
        rows.push({
          id: `o${++seq}`, status: 'QUEUED', attempts: 0, outcome: null, failureReason: null, claimedAt: null, processedAt: null,
          createdAt: new Date(Date.now() + seq), recipientLabel: null, recipientPhone: null, ...d,
        });
        count++;
      }
      return { count };
    }),
    findMany: jest.fn(async (a: { where?: any; take?: number; select?: Record<string, boolean> }) =>
      rows.filter((r) => match(r, a.where)).sort((x, y) => +x.createdAt - +y.createdAt).slice(0, a.take ?? Infinity).map((r) => ({ ...r })),
    ),
    findUnique: jest.fn(async (a: { where: { id: string } }) => {
      const r = rows.find((x) => x.id === a.where.id);
      return r ? { ...r } : null;
    }),
    findFirst: jest.fn(async (a: { where?: any }) => {
      const r = rows.filter((x) => match(x, a.where)).sort((x, y) => +x.createdAt - +y.createdAt)[0];
      return r ? { ...r } : null;
    }),
    updateMany: jest.fn(async (a: { where: any; data: any }) => {
      // Atomic per call (single-threaded JS) — exactly the guarantee a guarded UPDATE … WHERE status = … gives.
      const hit = rows.filter((r) => match(r, a.where));
      hit.forEach((r) => apply(r, a.data));
      return { count: hit.length };
    }),
    groupBy: jest.fn(async (a: { where: any }) => {
      const m = new Map<string, { kind: string; status: string; _count: { _all: number } }>();
      for (const r of rows.filter((x) => match(x, a.where))) {
        const k = `${r.kind}|${r.status}`;
        const g = m.get(k) ?? { kind: r.kind, status: r.status, _count: { _all: 0 } };
        g._count._all++;
        m.set(k, g);
      }
      return [...m.values()];
    }),
  };
  return { rows, prisma: { notificationOutbox } };
}

const row = (i: number, over: Partial<OutboxRowInput> = {}): OutboxRowInput => ({
  clientId: 'bajaj',
  sourceType: 'CREDIT_BATCH',
  sourceId: 'b1',
  kind: 'POINTS_CREDITED',
  dedupeKey: `p${i}`,
  recipientLabel: `O${i} · Owner ${i}`,
  recipientPhone: `99000000${String(i).padStart(2, '0')}`,
  payload: {
    method: 'notifyUserWithChannels',
    params: {
      clientId: 'bajaj', userId: `u${i}`, eventKey: 'POINTS_CREDITED', recipientPhone: `99000000${String(i).padStart(2, '0')}`,
      includeFreeChannels: true, vars: { ownerName: `Owner ${i}`, pointsCredited: 10 }, subject: 'Points credited', body: 'You earned 10 points.',
    },
  },
  ...over,
});

const sent: ChannelsOutcome = { free: true, sms: 'NOT_SENT', whatsapp: 'SENT' };

describe('NotificationOutboxService', () => {
  const OLD_ENV = process.env;
  let db: ReturnType<typeof fakeDb>;
  let notifications: { notifyUserWithChannelsOutcome: jest.Mock; notifyUser: jest.Mock };
  let svc: NotificationOutboxService;

  beforeEach(() => {
    process.env = { ...OLD_ENV, PUSH_WORKER_ENABLED: 'true' };
    db = fakeDb();
    notifications = {
      notifyUserWithChannelsOutcome: jest.fn(async () => sent),
      notifyUser: jest.fn(async () => undefined),
    };
    svc = new NotificationOutboxService(db.prisma as never, notifications as never);
  });
  afterEach(() => {
    process.env = OLD_ENV;
  });

  it('enqueueMany writes on the given client (the caller’s transaction) and a repeated recipient is a no-op', async () => {
    expect(await svc.enqueueMany(db.prisma as never, [row(1), row(2)])).toBe(2);
    expect(await svc.enqueueMany(db.prisma as never, [row(1), row(3)])).toBe(1);
    expect(db.rows.map((r) => r.dedupeKey)).toEqual(['p1', 'p2', 'p3']);
    expect(db.prisma.notificationOutbox.createMany.mock.calls[0][0].skipDuplicates).toBe(true);
  });

  it('is gated on PUSH_WORKER_ENABLED (same gate as the push/SMS worker) — off ⇒ nothing is claimed or sent', async () => {
    process.env.PUSH_WORKER_ENABLED = 'false';
    await svc.enqueueMany(db.prisma as never, [row(1)]);
    expect(await svc.drain()).toEqual({ processed: 0, reaped: 0 });
    expect(notifications.notifyUserWithChannelsOutcome).not.toHaveBeenCalled();
    expect(db.rows[0].status).toBe('QUEUED');
  });

  it('sends every row through the SAME fan-out with the recorded params, never more than the concurrency limit at once', async () => {
    await svc.enqueueMany(db.prisma as never, Array.from({ length: 23 }, (_, i) => row(i + 1)));
    let inFlight = 0;
    let peak = 0;
    notifications.notifyUserWithChannelsOutcome.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return sent;
    });
    const res = await svc.drain({ concurrency: 5 });
    expect(res.processed).toBe(23);
    expect(peak).toBe(5);
    expect(db.rows.every((r) => r.status === 'SENT' && r.attempts === 1)).toBe(true);
    // The exact params the confirm recorded (identical messages, just later).
    expect(notifications.notifyUserWithChannelsOutcome).toHaveBeenCalledWith((row(7).payload as { params: unknown }).params);
  });

  it('a pass stops claiming new rows after its budget — the rest stay QUEUED for the next pass (nothing lost)', async () => {
    await svc.enqueueMany(db.prisma as never, Array.from({ length: 10 }, (_, i) => row(i + 1)));
    notifications.notifyUserWithChannelsOutcome.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return sent;
    });
    const first = await svc.drain({ concurrency: 2, budgetMs: 40 });
    expect(first.processed).toBeGreaterThan(0);
    expect(first.processed).toBeLessThan(10);
    expect(db.rows.filter((r) => r.status === 'QUEUED').length).toBe(10 - first.processed);
    const second = await svc.drain({ concurrency: 5 });
    expect(first.processed + second.processed).toBe(10);
    expect(db.rows.every((r) => r.status === 'SENT')).toBe(true);
    expect(notifications.notifyUserWithChannelsOutcome).toHaveBeenCalledTimes(10);
  });

  it('idempotent: two drains racing (two instances / interval vs scheduler) send each row exactly once', async () => {
    await svc.enqueueMany(db.prisma as never, Array.from({ length: 12 }, (_, i) => row(i + 1)));
    const other = new NotificationOutboxService(db.prisma as never, notifications as never);
    notifications.notifyUserWithChannelsOutcome.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 2));
      return sent;
    });
    const [a, b] = await Promise.all([svc.drain(), other.drain()]);
    expect(a.processed + b.processed).toBe(12);
    expect(notifications.notifyUserWithChannelsOutcome).toHaveBeenCalledTimes(12);
    const phones = notifications.notifyUserWithChannelsOutcome.mock.calls.map((c) => c[0].recipientPhone);
    expect(new Set(phones).size).toBe(12);
  });

  it('a retried drain never re-sends a finished row (SENT / FAILED / SKIPPED are terminal)', async () => {
    await svc.enqueueMany(db.prisma as never, [row(1), row(2)]);
    notifications.notifyUserWithChannelsOutcome
      .mockResolvedValueOnce(sent)
      .mockResolvedValueOnce({ free: true, sms: 'NOT_SENT', whatsapp: 'FAILED', whatsappError: 'MSG91 500' });
    await svc.drain();
    await svc.drain();
    await svc.drain();
    expect(notifications.notifyUserWithChannelsOutcome).toHaveBeenCalledTimes(2);
  });

  it('a WhatsApp failure is recorded FAILED with the reason and COUNTED; a no-phone partner is SKIPPED with the reason', async () => {
    await svc.enqueueMany(db.prisma as never, [row(1), row(2), row(3)]);
    notifications.notifyUserWithChannelsOutcome
      .mockResolvedValueOnce(sent)
      .mockResolvedValueOnce({ free: true, sms: 'NOT_SENT', whatsapp: 'FAILED', whatsappError: 'MSG91 did not respond within 10s' })
      .mockResolvedValueOnce({ free: true, sms: 'NOT_SENT', whatsapp: 'NOT_SENT', notSentReason: 'No mobile number on file' });
    await svc.drain({ concurrency: 1 });
    const s = await svc.summary('bajaj', 'CREDIT_BATCH', 'b1');
    expect(s).toMatchObject({ total: 3, sent: 1, failed: 1, skipped: 1, pending: 0, done: true, oldestPendingAt: null });
    expect(s.byKind.POINTS_CREDITED).toEqual({ total: 3, sent: 1, failed: 1, skipped: 1, pending: 0 });
    expect(s.failures).toEqual([{ kind: 'POINTS_CREDITED', recipient: 'O2 · Owner 2', phoneLast4: '0002', reason: 'WhatsApp failed: MSG91 did not respond within 10s' }]);
    expect(s.skippedItems).toEqual([{ kind: 'POINTS_CREDITED', recipient: 'O3 · Owner 3', phoneLast4: '0003', reason: 'No mobile number on file' }]);
  });

  it('an unexpected throw mid-send closes the row FAILED ("may or may not have gone out") — never retried', async () => {
    await svc.enqueueMany(db.prisma as never, [row(1)]);
    notifications.notifyUserWithChannelsOutcome.mockRejectedValueOnce(new Error('boom'));
    await svc.drain();
    await svc.drain();
    expect(db.rows[0].status).toBe('FAILED');
    expect(db.rows[0].failureReason).toMatch(/may or may not have gone out; not re-sent: Error: boom/);
    expect(notifications.notifyUserWithChannelsOutcome).toHaveBeenCalledTimes(1);
  });

  it('restart-safe: a row stranded in PROCESSING (instance died mid-send) is closed FAILED, never re-sent; the rest still go out', async () => {
    await svc.enqueueMany(db.prisma as never, [row(1), row(2), row(3)]);
    // Row 1 was claimed by an instance that then died (claimedAt older than the stranded window).
    Object.assign(db.rows[0], { status: 'PROCESSING', claimedAt: new Date(Date.now() - (OUTBOX_STRANDED_MIN + 1) * 60_000), attempts: 1 });
    // Row 2 is being sent RIGHT NOW by a live instance (fresh claim) — must not be touched.
    Object.assign(db.rows[1], { status: 'PROCESSING', claimedAt: new Date(), attempts: 1 });
    const res = await svc.drain();
    expect(res).toEqual({ processed: 1, reaped: 1 });
    expect(db.rows[0]).toMatchObject({ status: 'FAILED', failureReason: INTERRUPTED_REASON });
    expect(db.rows[1].status).toBe('PROCESSING');
    expect(db.rows[2].status).toBe('SENT');
    expect(notifications.notifyUserWithChannelsOutcome).toHaveBeenCalledTimes(1);
    const s = await svc.summary('bajaj', 'CREDIT_BATCH', 'b1');
    expect(s).toMatchObject({ sent: 1, failed: 1, pending: 1, done: false });
    expect(s.oldestPendingAt).toEqual(db.rows[1].createdAt);
  });

  it('a notifyUser (bell + push only) row is SENT after the call', async () => {
    await svc.enqueueMany(db.prisma as never, [
      row(1, { kind: 'POINTS_DEDUCTED', recipientPhone: null, payload: { method: 'notifyUser', params: { userId: 'u1', body: 'x' } } }),
    ]);
    await svc.drain();
    expect(notifications.notifyUser).toHaveBeenCalledWith({ userId: 'u1', body: 'x' });
    expect(db.rows[0].status).toBe('SENT');
  });

  it('summary is tenant- and source-scoped', async () => {
    await svc.enqueueMany(db.prisma as never, [row(1), row(2, { sourceId: 'b2' }), row(3, { clientId: 'deoleo' })]);
    const s = await svc.summary('bajaj', 'CREDIT_BATCH', 'b1');
    expect(s.total).toBe(1);
    expect(s.pending).toBe(1);
  });

  it('a drain that hits a DB error never throws (scheduler / interval stay alive)', async () => {
    db.prisma.notificationOutbox.updateMany.mockRejectedValueOnce(new Error('relation "notification_outbox" does not exist'));
    await expect(svc.drain()).resolves.toEqual({ processed: 0, reaped: 0 });
  });
});

describe('classifyOutcome', () => {
  it.each<[ChannelsOutcome, string, RegExp | null]>([
    [{ free: true, sms: 'NOT_SENT', whatsapp: 'SENT' }, 'SENT', null],
    [{ free: true, sms: 'QUEUED', whatsapp: 'NOT_SENT' }, 'SENT', null],
    [{ free: true, sms: 'NOT_SENT', whatsapp: 'FAILED', whatsappError: 'x' }, 'FAILED', /WhatsApp failed: x/],
    [{ free: true, sms: 'FAILED', smsError: 'fk', whatsapp: 'SENT' }, 'FAILED', /WhatsApp sent; SMS could not be queued: fk/],
    [{ free: true, sms: 'NOT_SENT', whatsapp: 'NOT_SENT', configError: 'settings down' }, 'FAILED', /settings down/],
    [{ free: true, sms: 'NOT_SENT', whatsapp: 'NOT_SENT', notSentReason: 'No mobile number on file' }, 'SKIPPED', /No mobile number/],
  ])('%j → %s', (o, status, reason) => {
    const r = classifyOutcome(o);
    expect(r.status).toBe(status);
    if (reason) expect(r.failureReason).toMatch(reason);
    else expect(r.failureReason).toBeNull();
  });
});
