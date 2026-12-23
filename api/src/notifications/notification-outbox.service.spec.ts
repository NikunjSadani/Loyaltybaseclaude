// Notification OUTBOX (incident 2026-12-23): durable, idempotent, bounded drain of per-recipient fan-outs, driven only
// by the push-drain scheduler request. Run: npx jest src/notifications/notification-outbox.service.spec.ts
import {
  decideSettle,
  IN_APP_ONLY_NOTE,
  NEVER_SENT_REASON,
  NotificationOutboxService,
  OUTBOX_BREAKER_THRESHOLD,
  OUTBOX_MAX_ATTEMPTS,
  OUTBOX_STRANDED_MIN,
  roundRobinByClient,
  SEND_STARTED_UNKNOWN_REASON,
  type OutboxRowInput,
} from './notification-outbox.service';
import type { ChannelsOutcome } from './notifications.service';

type Row = Record<string, any> & { id: string; status: string; createdAt: Date };

/** In-memory notification_outbox + wallet with the semantics the service relies on (guarded updateMany, unique key). */
function fakeDb() {
  const rows: Row[] = [];
  const wallets = new Map<string, number>();
  let seq = 0;
  const cond = (val: any, v: any): boolean => {
    if (v === null) return val === null || val === undefined;
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return (v.in as unknown[]).includes(val);
      if ('not' in v) return v.not === null ? val !== null && val !== undefined : val !== v.not;
      if ('lt' in v) return val !== null && val !== undefined && val < v.lt;
      if ('lte' in v) return val !== null && val !== undefined && val <= v.lte;
      if ('gt' in v) return val !== null && val !== undefined && val > v.gt;
    }
    return val === v;
  };
  const match = (r: Row, w: Record<string, any> = {}): boolean =>
    Object.entries(w).every(([k, v]) => (k === 'OR' ? (v as any[]).some((x) => match(r, x)) : cond(r[k], v)));
  const apply = (r: Row, data: Record<string, any>) => {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && 'increment' in v) r[k] += v.increment;
      else if (v && typeof v === 'object' && (v as any).constructor?.name === 'NullTypesEnumValue') r[k] = null;
      else r[k] = v;
    }
  };
  const sorted = (w: any, orderBy?: any) => {
    const list = rows.filter((r) => match(r, w));
    if (orderBy?.id) list.sort((a, b) => (a.id < b.id ? -1 : 1));
    else list.sort((a, b) => +a.createdAt - +b.createdAt);
    return list;
  };
  const notificationOutbox = {
    createMany: jest.fn(async ({ data, skipDuplicates }: { data: any[]; skipDuplicates?: boolean }) => {
      let count = 0;
      for (const d of data) {
        if (rows.some((r) => r.sourceType === d.sourceType && r.sourceId === d.sourceId && r.kind === d.kind && r.dedupeKey === d.dedupeKey)) {
          if (!skipDuplicates) throw new Error('P2002');
          continue;
        }
        seq++;
        rows.push({
          id: `o${String(seq).padStart(4, '0')}`, status: 'QUEUED', attempts: 0, outcome: null, failureReason: null, failureKind: null,
          note: null, claimedAt: null, processedAt: null, nextAttemptAt: null, sendStartedAt: null, freeLegDone: false,
          createdAt: new Date(Date.now() + seq), ...d,
        });
        count++;
      }
      return { count };
    }),
    findMany: jest.fn(async (a: { where?: any; take?: number; orderBy?: any; distinct?: string[] }) => {
      let list = sorted(a.where, a.orderBy);
      if (a.distinct) list = list.filter((r, i) => list.findIndex((x) => x[a.distinct![0]] === r[a.distinct![0]]) === i);
      return list.slice(0, a.take ?? Infinity).map((r) => ({ ...r }));
    }),
    findUnique: jest.fn(async (a: { where: { id: string } }) => {
      const r = rows.find((x) => x.id === a.where.id);
      return r ? { ...r } : null;
    }),
    findFirst: jest.fn(async (a: { where?: any }) => {
      const r = sorted(a.where)[0];
      return r ? { ...r } : null;
    }),
    count: jest.fn(async (a: { where?: any }) => rows.filter((r) => match(r, a.where)).length),
    updateMany: jest.fn(async (a: { where: any; data: any }) => {
      const hit = rows.filter((r) => match(r, a.where));
      hit.forEach((r) => apply(r, a.data));
      return { count: hit.length };
    }),
    groupBy: jest.fn(async (a: { where: any }) => {
      const m = new Map<string, { kind: string; status: string; _count: { _all: number } }>();
      for (const r of rows.filter((x) => match(x, a.where))) {
        const g = m.get(`${r.kind}|${r.status}`) ?? { kind: r.kind, status: r.status, _count: { _all: 0 } };
        g._count._all++;
        m.set(`${r.kind}|${r.status}`, g);
      }
      return [...m.values()];
    }),
  };
  const wallet = {
    findFirst: jest.fn(async (a: { where: { partnerId: string } }) =>
      wallets.has(a.where.partnerId) ? { redeemablePoints: wallets.get(a.where.partnerId) } : null,
    ),
  };
  return { rows, wallets, prisma: { notificationOutbox, wallet } };
}

const phone = (i: number) => `99000000${String(i).padStart(2, '0')}`;
const row = (i: number, over: Partial<OutboxRowInput> = {}): OutboxRowInput => ({
  clientId: 'bajaj',
  sourceType: 'CREDIT_BATCH',
  sourceId: 'b1',
  kind: 'POINTS_CREDITED',
  dedupeKey: `p${i}`,
  recipientLabel: `O${i}`,
  recipientPhone: phone(i),
  payload: {
    method: 'notifyUserWithChannels',
    params: {
      clientId: 'bajaj', userId: `u${i}`, eventKey: 'POINTS_CREDITED', recipientPhone: phone(i), includeFreeChannels: true,
      vars: { ownerName: `Owner ${i}`, pointsCredited: 10, redeemableBalance: 100 }, subject: 'Points credited', body: 'You earned 10 points.',
    },
    refresh: { redeemableBalanceOfPartner: `p${i}` },
  },
  ...over,
});

const sent: ChannelsOutcome = { free: true, sms: 'NOT_SENT', whatsapp: 'SENT' };
const waFail = (kind: any, status: number | null = null): ChannelsOutcome => ({
  free: true, sms: 'NOT_SENT', whatsapp: 'FAILED', whatsappError: `err ${kind} ${status ?? ''}`.trim(), whatsappFailure: { kind, status },
});

describe('NotificationOutboxService', () => {
  const OLD_ENV = process.env;
  let db: ReturnType<typeof fakeDb>;
  let notifications: { notifyUserWithChannelsOutcome: jest.Mock; notifyUser: jest.Mock };
  let svc: NotificationOutboxService;
  const enqueue = (rows: OutboxRowInput[]) => svc.enqueueMany(db.prisma as never, rows);

  beforeEach(() => {
    process.env = { ...OLD_ENV, PUSH_WORKER_ENABLED: 'true' };
    db = fakeDb();
    notifications = { notifyUserWithChannelsOutcome: jest.fn(async () => sent), notifyUser: jest.fn(async () => undefined) };
    svc = new NotificationOutboxService(db.prisma as never, notifications as never);
  });
  afterEach(() => {
    process.env = OLD_ENV;
  });

  it('has NO in-process timer (the API is CPU-throttled) — only the scheduler request drives it', () => {
    const proto = NotificationOutboxService.prototype as unknown as Record<string, unknown>;
    expect(proto.tick).toBeUndefined();
    const meta = Reflect.getMetadataKeys(proto.drain as object).concat(Reflect.getMetadataKeys(proto));
    expect(meta.some((k) => String(k).includes('SCHEDULE'))).toBe(false);
  });

  it('enqueueMany writes on the given client, keeps last-4 for display, and a repeated recipient is a no-op', async () => {
    expect(await enqueue([row(1), row(2)])).toBe(2);
    expect(await enqueue([row(1), row(3)])).toBe(1);
    expect(db.rows.map((r) => [r.dedupeKey, r.phoneLast4])).toEqual([['p1', '0001'], ['p2', '0002'], ['p3', '0003']]);
  });

  it('is gated on PUSH_WORKER_ENABLED — off ⇒ nothing is claimed or sent', async () => {
    process.env.PUSH_WORKER_ENABLED = 'false';
    await enqueue([row(1)]);
    expect(await svc.drain()).toEqual({ processed: 0, reaped: 0, breakerOpen: false });
    expect(db.rows[0].status).toBe('QUEUED');
  });

  it('sends through the SAME fan-out, never more than 5 at once, with the balance re-read at send time', async () => {
    await enqueue(Array.from({ length: 23 }, (_, i) => row(i + 1)));
    db.wallets.set('p7', 42);
    let inFlight = 0;
    let peak = 0;
    notifications.notifyUserWithChannelsOutcome.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return sent;
    });
    expect((await svc.drain()).processed).toBe(23);
    expect(peak).toBe(5);
    expect(db.rows.every((r) => r.status === 'SENT' && r.attempts === 1)).toBe(true);
    const p7 = notifications.notifyUserWithChannelsOutcome.mock.calls.map((c) => c[0]).find((p) => p.userId === 'u7');
    expect(p7).toMatchObject({ recipientPhone: phone(7), includeFreeChannels: true, vars: { ownerName: 'Owner 7', redeemableBalance: 42 } });
  });

  it('a failed balance re-read falls back to the confirm-time snapshot', async () => {
    await enqueue([row(1)]);
    db.prisma.wallet.findFirst.mockRejectedValueOnce(new Error('db blip'));
    await svc.drain();
    expect(notifications.notifyUserWithChannelsOutcome.mock.calls[0][0].vars.redeemableBalance).toBe(100);
  });

  it('a pass stops claiming after its budget and after the per-pass global cap — the rest stay QUEUED', async () => {
    await enqueue(Array.from({ length: 10 }, (_, i) => row(i + 1)));
    expect((await svc.drain({ maxClaims: 4 })).processed).toBe(4);
    expect(db.rows.filter((r) => r.status === 'QUEUED')).toHaveLength(6);
    notifications.notifyUserWithChannelsOutcome.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return sent;
    });
    const second = await svc.drain({ concurrency: 2, budgetMs: 40 });
    expect(second.processed).toBeGreaterThan(0);
    expect(second.processed).toBeLessThan(6);
    await svc.drain();
    expect(db.rows.every((r) => r.status === 'SENT')).toBe(true);
    expect(notifications.notifyUserWithChannelsOutcome).toHaveBeenCalledTimes(10);
  });

  it('a scheduler call during a running pass awaits THAT pass (same result) instead of returning early', async () => {
    await enqueue(Array.from({ length: 6 }, (_, i) => row(i + 1)));
    notifications.notifyUserWithChannelsOutcome.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return sent;
    });
    const a = svc.drain();
    const b = svc.drain();
    expect(b).toBe(a);
    expect(await b).toEqual({ processed: 6, reaped: 0, breakerOpen: false });
    expect(notifications.notifyUserWithChannelsOutcome).toHaveBeenCalledTimes(6);
  });

  it('idempotent: two instances racing send each row exactly once', async () => {
    await enqueue(Array.from({ length: 12 }, (_, i) => row(i + 1)));
    const other = new NotificationOutboxService(db.prisma as never, notifications as never);
    notifications.notifyUserWithChannelsOutcome.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 2));
      return sent;
    });
    const [a, b] = await Promise.all([svc.drain(), other.drain()]);
    expect(a.processed + b.processed).toBe(12);
    expect(new Set(notifications.notifyUserWithChannelsOutcome.mock.calls.map((c) => c[0].recipientPhone)).size).toBe(12);
    expect(notifications.notifyUserWithChannelsOutcome).toHaveBeenCalledTimes(12);
  });

  it('settled SENT / SKIPPED rows drop the full phone + owner name (last 4 kept); FAILED rows keep them for a resend', async () => {
    await enqueue([row(1), row(2), row(3)]);
    notifications.notifyUserWithChannelsOutcome
      .mockResolvedValueOnce(sent)
      .mockResolvedValueOnce({ free: true, sms: 'NOT_SENT', whatsapp: 'NOT_SENT', notSentReason: 'No mobile number on file' })
      .mockResolvedValueOnce(waFail('PROVIDER'));
    await svc.drain({ concurrency: 1 });
    for (const r of db.rows.slice(0, 2)) {
      expect(r.recipientPhone).toBeNull();
      expect(r.payload.params.recipientPhone).toBeNull();
      expect(r.payload.params.vars.ownerName).toBeUndefined();
      expect(r.phoneLast4).toMatch(/^\d{4}$/);
    }
    expect(db.rows[2]).toMatchObject({ status: 'FAILED', failureKind: 'DEFINITE', recipientPhone: phone(3) });
  });

  it('outcomes are classified, counted and listed (first 20 only in the poll); ambiguous ones say "may have been sent"', async () => {
    await enqueue([row(1), row(2), row(3), row(4)]);
    notifications.notifyUserWithChannelsOutcome
      .mockResolvedValueOnce(sent)
      .mockResolvedValueOnce(waFail('TIMEOUT'))
      .mockResolvedValueOnce({ free: true, sms: 'NOT_SENT', whatsapp: 'NOT_SENT', notSentReason: 'No mobile number on file' })
      .mockResolvedValueOnce({ free: true, sms: 'NOT_SENT', whatsapp: 'NOT_SENT', notSentReason: 'WhatsApp/SMS are not switched on for this message' });
    await svc.drain({ concurrency: 1 });
    const s = await svc.summary('bajaj', 'CREDIT_BATCH', 'b1');
    expect(s).toMatchObject({ total: 4, sent: 2, failed: 1, skipped: 1, pending: 0, done: true, resendable: 0, itemsTruncated: false });
    expect(db.rows[3]).toMatchObject({ status: 'SENT', note: IN_APP_ONLY_NOTE });
    expect(s.failures).toEqual([
      expect.objectContaining({ recipient: 'O2', phoneLast4: '0002', result: 'FAILED', mayHaveBeenSent: true, resendable: false }),
    ]);
    expect(s.failures[0].reason).toMatch(/may or may not have gone out/);
    expect(s.skippedItems).toEqual([
      expect.objectContaining({ recipient: 'O3', result: 'NOT_SENT', reason: `No mobile number on file (${IN_APP_ONLY_NOTE})` }),
    ]);
  });

  it('a timeout is NEVER retried; a refused connection is re-queued with backoff, never repeats the free leg, then gives up', async () => {
    await enqueue([row(1), row(2)]);
    notifications.notifyUserWithChannelsOutcome.mockImplementation(async (p: { userId: string }) =>
      p.userId === 'u1' ? waFail('TIMEOUT') : waFail('TRANSPORT_REFUSED'),
    );
    await svc.drain({ concurrency: 1 });
    expect(db.rows[0]).toMatchObject({ status: 'FAILED', failureKind: 'AMBIGUOUS' });
    const r2 = db.rows[1];
    expect(r2).toMatchObject({ status: 'QUEUED', attempts: 1, freeLegDone: true });
    expect(+r2.nextAttemptAt - Date.now()).toBeGreaterThan(50_000);
    // Not due yet → the next pass does not touch it.
    await svc.drain();
    expect(notifications.notifyUserWithChannelsOutcome).toHaveBeenCalledTimes(2);
    for (let i = 2; i <= OUTBOX_MAX_ATTEMPTS; i++) {
      r2.nextAttemptAt = new Date(Date.now() - 1);
      await svc.drain();
    }
    const retries = notifications.notifyUserWithChannelsOutcome.mock.calls.filter((c) => c[0].userId === 'u2');
    expect(retries).toHaveLength(OUTBOX_MAX_ATTEMPTS);
    expect(retries.slice(1).every((c) => c[0].includeFreeChannels === false)).toBe(true); // bell/push once only
    expect(r2).toMatchObject({ status: 'FAILED', failureKind: 'DEFINITE', attempts: OUTBOX_MAX_ATTEMPTS });
    expect(r2.failureReason).toMatch(/^Not sent after 4 attempts/);
  });

  it('circuit breaker: after 5 consecutive MSG91 5xx the pass stops claiming; the rest stay QUEUED (not failed)', async () => {
    await enqueue(Array.from({ length: 9 }, (_, i) => row(i + 1)));
    notifications.notifyUserWithChannelsOutcome.mockResolvedValue(waFail('HTTP', 503));
    const res = await svc.drain({ concurrency: 1 });
    expect(res).toMatchObject({ processed: OUTBOX_BREAKER_THRESHOLD, breakerOpen: true });
    expect(db.rows.filter((r) => r.attempts === 0 && r.status === 'QUEUED')).toHaveLength(9 - OUTBOX_BREAKER_THRESHOLD);
    expect(db.rows.filter((r) => r.status === 'FAILED')).toHaveLength(0); // 5xx is a certain non-send → re-queued
  });

  it('a per-recipient rejection does not trip the breaker', async () => {
    await enqueue(Array.from({ length: 7 }, (_, i) => row(i + 1)));
    notifications.notifyUserWithChannelsOutcome.mockResolvedValue(waFail('PROVIDER'));
    const res = await svc.drain({ concurrency: 1 });
    expect(res).toMatchObject({ processed: 7, breakerOpen: false });
  });

  it('reaper: claimed-but-never-sent → back to QUEUED; send started → FAILED "may or may not"; a live claim is untouched', async () => {
    await enqueue([row(1), row(2), row(3), row(4)]);
    const old = new Date(Date.now() - (OUTBOX_STRANDED_MIN + 1) * 60_000);
    Object.assign(db.rows[0], { status: 'PROCESSING', claimedAt: old, attempts: 1, sendStartedAt: null });
    Object.assign(db.rows[1], { status: 'PROCESSING', claimedAt: old, attempts: 1, sendStartedAt: old });
    Object.assign(db.rows[2], { status: 'PROCESSING', claimedAt: new Date(), attempts: 1, sendStartedAt: new Date() });
    const res = await svc.drain({ concurrency: 1 });
    expect(res.reaped).toBe(2);
    expect(db.rows[1]).toMatchObject({ status: 'FAILED', failureKind: 'AMBIGUOUS', failureReason: SEND_STARTED_UNKNOWN_REASON });
    expect(db.rows[2].status).toBe('PROCESSING');
    // Row 1 (never sent) was re-queued and then sent in the same pass; row 4 too.
    expect(db.rows[0].status).toBe('SENT');
    expect(db.rows[3].status).toBe('SENT');
    expect(NEVER_SENT_REASON).toMatch(/was not sent/);
  });

  it('sendStartedAt is recorded BEFORE the paid send', async () => {
    await enqueue([row(1)]);
    notifications.notifyUserWithChannelsOutcome.mockImplementation(async () => {
      expect(db.rows[0].sendStartedAt).toBeInstanceOf(Date);
      return sent;
    });
    await svc.drain();
    expect(notifications.notifyUserWithChannelsOutcome).toHaveBeenCalledTimes(1);
  });

  it('"Resend failed" re-queues only certain non-sends — never "may have been sent" or partial sends', async () => {
    await enqueue([row(1), row(2), row(3)]);
    notifications.notifyUserWithChannelsOutcome
      .mockResolvedValueOnce(waFail('PROVIDER'))
      .mockResolvedValueOnce(waFail('TIMEOUT'))
      .mockResolvedValueOnce({ ...waFail('PROVIDER'), sms: 'QUEUED' });
    await svc.drain({ concurrency: 1 });
    expect(db.rows.map((r) => r.failureKind)).toEqual(['DEFINITE', 'AMBIGUOUS', 'PARTIAL']);
    expect(await svc.resendDefiniteFailures('bajaj', 'CREDIT_BATCH', 'b1')).toBe(1);
    expect(await svc.resendDefiniteFailures('deoleo', 'CREDIT_BATCH', 'b1')).toBe(0); // tenant-scoped
    notifications.notifyUserWithChannelsOutcome.mockResolvedValue(sent);
    await svc.drain();
    expect(db.rows.map((r) => r.status)).toEqual(['SENT', 'FAILED', 'FAILED']);
  });

  it('a notifyUser (bell + push only) row is SENT after the call', async () => {
    await enqueue([row(1, { kind: 'POINTS_DEDUCTED', recipientPhone: null, payload: { method: 'notifyUser', params: { userId: 'u1', body: 'x' } } })]);
    await svc.drain();
    expect(notifications.notifyUser).toHaveBeenCalledWith({ userId: 'u1', body: 'x' });
    expect(db.rows[0]).toMatchObject({ status: 'SENT', freeLegDone: true });
  });

  it('poll items are capped (itemsTruncated); the full list pages with no cap', async () => {
    await enqueue(Array.from({ length: 25 }, (_, i) => row(i + 1)));
    notifications.notifyUserWithChannelsOutcome.mockResolvedValue(waFail('PROVIDER'));
    await svc.drain();
    const s = await svc.summary('bajaj', 'CREDIT_BATCH', 'b1', 20);
    expect(s.failures).toHaveLength(20);
    expect(s.itemsTruncated).toBe(true);
    const p1 = await svc.itemsPage('bajaj', 'CREDIT_BATCH', 'b1', null, 10);
    const p2 = await svc.itemsPage('bajaj', 'CREDIT_BATCH', 'b1', p1.nextCursor, 10);
    const p3 = await svc.itemsPage('bajaj', 'CREDIT_BATCH', 'b1', p2.nextCursor, 10);
    expect([p1.items.length, p2.items.length, p3.items.length, p3.nextCursor]).toEqual([10, 10, 5, null]);
    expect(new Set([...p1.items, ...p2.items, ...p3.items].map((i) => i.id)).size).toBe(25);
  });

  it('round-robins tenants within a pass (one big batch cannot starve another)', async () => {
    await enqueue([row(1), row(2), row(3), row(4, { clientId: 'deoleo' }), row(5, { clientId: 'deoleo' })]);
    await svc.drain({ concurrency: 1 });
    expect(notifications.notifyUserWithChannelsOutcome.mock.calls.map((c) => c[0].userId)).toEqual(['u1', 'u4', 'u2', 'u5', 'u3']);
    expect(roundRobinByClient([{ clientId: 'a' }, { clientId: 'a' }, { clientId: 'b' }]).map((r) => r.clientId)).toEqual(['a', 'b', 'a']);
  });

  it('staleBacklog counts rows waiting more than 15 minutes (digest / rollback check)', async () => {
    await enqueue([row(1), row(2)]);
    db.rows[0].createdAt = new Date(Date.now() - 16 * 60_000);
    expect(await svc.staleBacklog(15)).toEqual({ count: 1, oldestAt: db.rows[0].createdAt, clients: ['bajaj'] });
  });

  it('a drain that hits a DB error never throws', async () => {
    db.prisma.notificationOutbox.updateMany.mockRejectedValueOnce(new Error('relation "notification_outbox" does not exist'));
    await expect(svc.drain()).resolves.toEqual({ processed: 0, reaped: 0, breakerOpen: false });
  });
});

describe('decideSettle', () => {
  const base: ChannelsOutcome = { free: true, sms: 'NOT_SENT', whatsapp: 'NOT_SENT' };
  it.each<[string, ChannelsOutcome, number, Partial<ReturnType<typeof decideSettle>>]>([
    ['WhatsApp sent', sent, 1, { status: 'SENT', providerFailure: false }],
    ['SMS queued', { ...base, sms: 'QUEUED' }, 1, { status: 'SENT' }],
    ['no paid channel + bell', { ...base, notSentReason: 'WhatsApp/SMS are not switched on for this message' }, 1, { status: 'SENT', note: IN_APP_ONLY_NOTE }],
    ['no paid channel, no bell', { ...base, free: false, notSentReason: 'WhatsApp/SMS are not switched on for this message' }, 1, { status: 'SKIPPED' }],
    ['timeout', waFail('TIMEOUT'), 1, { status: 'FAILED', failureKind: 'AMBIGUOUS', providerFailure: true }],
    ['connection reset', waFail('TRANSPORT_OTHER'), 1, { status: 'FAILED', failureKind: 'AMBIGUOUS', providerFailure: true }],
    ['unreadable 200', waFail('UNREADABLE'), 1, { status: 'FAILED', failureKind: 'AMBIGUOUS', providerFailure: false }],
    ['refused', waFail('TRANSPORT_REFUSED'), 1, { status: 'REQUEUE', providerFailure: true }],
    ['429', waFail('HTTP', 429), 2, { status: 'REQUEUE', providerFailure: true }],
    ['502 last attempt', waFail('HTTP', 502), OUTBOX_MAX_ATTEMPTS, { status: 'FAILED', failureKind: 'DEFINITE' }],
    ['401', waFail('HTTP', 401), 1, { status: 'FAILED', failureKind: 'DEFINITE', providerFailure: true }],
    ['400', waFail('HTTP', 400), 1, { status: 'FAILED', failureKind: 'DEFINITE', providerFailure: false }],
    ['blocked template', waFail('BLOCKED'), 1, { status: 'FAILED', failureKind: 'DEFINITE' }],
    ['settings unreadable', { ...base, configError: 'Notification settings could not be read' }, 1, { status: 'REQUEUE' }],
    ['WhatsApp sent, SMS row failed', { ...sent, sms: 'FAILED', smsError: 'fk' }, 1, { status: 'FAILED', failureKind: 'PARTIAL' }],
  ])('%s', (_l, o, attempts, want) => {
    expect(decideSettle(o, attempts, o.free)).toMatchObject(want);
  });
});
