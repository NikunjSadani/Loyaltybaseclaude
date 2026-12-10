/**
 * WP-W7 — pure rules for the staff screens: who is calling (viewer kind), which nav items apply, who sees amounts
 * (D1′ scope: SALES never see an unrevealed amount), who may download Excel (OQ-19: SALES only at ZNM / NSM),
 * transaction scopes, card masking, delivery state per channel, the message counters (failed / never sent) and the
 * "waiting" counter for the APPROVED / CREDITED messages (M9).
 */
import {
  canExport,
  carriesCurrentLink,
  countMessages,
  deliveryOf,
  maskCards,
  navFor,
  resolveScope,
  ScopeError,
  seesAmounts,
  viewerKindOf,
  waitingOf,
  type MessageIn,
} from './reports.rules';
import type { ScratchReceiptState } from '../redeem/scratch-delivery-status';
import * as rules from './reports.rules';

const NOW = new Date('2026-12-01T10:00:00.000Z').getTime();
const ago = (ms: number) => new Date(NOW - ms);

describe('viewerKindOf', () => {
  it('maps every scratch staff role; GIFSY must be assumed; others are null', () => {
    expect(viewerKindOf('SALES_ISR', false)).toBe('SALES');
    expect(viewerKindOf('SALES_HO', false)).toBe('SALES');
    expect(viewerKindOf('CLIENT_ADMIN', false)).toBe('HO');
    expect(viewerKindOf('MIS_USER', false)).toBe('MIS');
    expect(viewerKindOf('GIFSY_ADMIN', true)).toBe('GIFSY');
    expect(viewerKindOf('GIFSY_ADMIN', false)).toBeNull();
    expect(viewerKindOf('GIFSY_STAFF', true)).toBeNull();
    expect(viewerKindOf('RETAILER', false)).toBeNull();
  });
});

describe('seesAmounts / canExport (D1′ scope, OQ-19)', () => {
  it('HO, Gifsy and MIS see amounts; SALES never', () => {
    expect(seesAmounts('HO')).toBe(true);
    expect(seesAmounts('GIFSY')).toBe(true);
    expect(seesAmounts('MIS')).toBe(true);
    expect(seesAmounts('SALES')).toBe(false);
  });
  it('Excel: HO / Gifsy / MIS always; SALES only at the ZNM and NSM levels (any case)', () => {
    expect(canExport('HO', null)).toBe(true);
    expect(canExport('GIFSY', null)).toBe(true);
    expect(canExport('MIS', null)).toBe(true);
    expect(canExport('SALES', 'ZNM')).toBe(true);
    expect(canExport('SALES', 'nsm')).toBe(true);
    for (const code of ['XSR', 'SO', 'ASM', 'RSM', null, '']) expect(canExport('SALES', code)).toBe(false);
  });
});

describe('navFor', () => {
  it('SALES: Allocate only with someone below them; Redeem always; no Setup; Reports only when they may download', () => {
    expect(navFor('SALES', { hasTeam: true })).toEqual({ dashboard: true, allocate: true, redeem: true, transactions: true, setup: false, reports: false, unclaimed: true, approvals: false, cardHistory: true });
    expect(navFor('SALES', { hasTeam: false })).toEqual({ dashboard: true, allocate: false, redeem: true, transactions: true, setup: false, reports: false, unclaimed: true, approvals: false, cardHistory: false });
    expect(navFor('SALES', { hasTeam: true, canExport: true }).reports).toBe(true);
    // a stray canApprove never gives SALES Approvals
    expect(navFor('SALES', { hasTeam: true, canApprove: true }).approvals).toBe(false);
  });
  it('MIS: Approvals ONLY with a live approver grant (owner 2026-12-07); nothing else changes', () => {
    const without = navFor('MIS', { hasTeam: false });
    const withGrant = navFor('MIS', { hasTeam: false, canApprove: true });
    expect(without.approvals).toBe(false);
    expect(withGrant).toEqual({ ...without, approvals: true });
    expect(withGrant).toMatchObject({ allocate: false, redeem: false, setup: false });
  });
  it('HO: Allocate (pool operator), no Redeem; Gifsy also Setup; MIS read-only = Dashboard + Transactions + Reports + Unclaimed', () => {
    expect(navFor('HO', { hasTeam: false })).toEqual({ dashboard: true, allocate: true, redeem: false, transactions: true, setup: false, reports: true, unclaimed: true, approvals: true, cardHistory: true });
    expect(navFor('GIFSY', { hasTeam: false })).toEqual({ dashboard: true, allocate: true, redeem: false, transactions: true, setup: true, reports: true, unclaimed: true, approvals: true, cardHistory: true });
    expect(navFor('MIS', { hasTeam: true })).toEqual({ dashboard: true, allocate: false, redeem: false, transactions: true, setup: false, reports: true, unclaimed: true, approvals: false, cardHistory: true });
  });
});

describe('resolveScope', () => {
  const team = new Set(['me', 'so1', 'xsr-removed']);
  it('SALES: mine = only me; team (default) = me + downline incl. removed reps', () => {
    expect(resolveScope('SALES', undefined, { me: 'me', team })).toEqual({ scope: 'team', salesUserIds: ['me', 'so1', 'xsr-removed'] });
    expect(resolveScope('SALES', 'mine', { me: 'me', team })).toEqual({ scope: 'mine', salesUserIds: ['me'] });
  });
  it('SALES asking for the whole brand is refused loudly', () => {
    expect(() => resolveScope('SALES', 'all', { me: 'me', team })).toThrow(ScopeError);
  });
  it('HO / Gifsy / MIS: the whole brand (null = no rep filter); team/mine refused', () => {
    expect(resolveScope('HO', undefined, null)).toEqual({ scope: 'all', salesUserIds: null });
    expect(resolveScope('MIS', 'all', null)).toEqual({ scope: 'all', salesUserIds: null });
    expect(() => resolveScope('GIFSY', 'team', null)).toThrow(ScopeError);
  });
});

describe('maskCards — SALES never get an unrevealed amount', () => {
  const cards = [
    { id: 'c1', cardNumber: 'PL-AAAAAAAA', slot: 1, amountPaise: 5000n, revealedAt: ago(1000), approvalStatus: 'PENDING', payoutStatus: 'NONE' },
    { id: 'c2', cardNumber: 'PL-BBBBBBBB', slot: 2, amountPaise: 10000n, revealedAt: null, approvalStatus: 'PENDING', payoutStatus: 'NONE' },
  ];
  it('SALES: revealed amount shown, unrevealed amount null + hidden flag; total null until every card is revealed', () => {
    const m = maskCards(cards, false);
    expect(m.cards[0]).toMatchObject({ amountPaise: '5000', amountHidden: false, revealed: true });
    expect(m.cards[1]).toMatchObject({ amountPaise: null, amountHidden: true, revealed: false });
    expect(m.totalAmountPaise).toBeNull();
    expect(m.revealedAmountPaise).toBe('5000');
    expect(JSON.stringify(m)).not.toContain('10000');
  });
  it('SALES: once every card is revealed the total is shown', () => {
    const m = maskCards(cards.map((c) => ({ ...c, revealedAt: ago(5) })), false);
    expect(m.totalAmountPaise).toBe('15000');
    expect(m.cards.every((c) => !c.amountHidden)).toBe(true);
  });
  it('HO / Gifsy / MIS: every amount and the total', () => {
    const m = maskCards(cards, true);
    expect(m.cards.map((c) => c.amountPaise)).toEqual(['5000', '10000']);
    expect(m.cards[1].amountHidden).toBe(false);
    expect(m.totalAmountPaise).toBe('15000');
  });
  it('sorts by slot', () => {
    expect(maskCards([cards[1], cards[0]], true).cards.map((c) => c.slot)).toEqual([1, 2]);
  });
});

describe('deliveryOf — latest LINK / LINK_RESEND message per channel', () => {
  // Every message here carried the current link (H); the current-link rule has its own describe below.
  const H = 'hash-current';
  const dOf = (m: MessageIn[], now: number, receipts: Map<string, ScratchReceiptState> = new Map()) =>
    deliveryOf(m.map((x) => ({ bodyVarsRef: { linkTokenHash: H }, ...x })), now, receipts, H);
  it('picks the newest link message per channel; QUEUED older than 2 min = NEVER_SENT', () => {
    const d = dOf(
      [
        { kind: 'LINK', channel: 'WHATSAPP', status: 'FAILED', error: 'x', createdAt: ago(600_000), sentAt: null, attemptedAt: ago(600_000) },
        { kind: 'LINK_RESEND', channel: 'WHATSAPP', status: 'SENT', error: null, createdAt: ago(60_000), sentAt: ago(59_000), attemptedAt: ago(60_000) },
        { kind: 'LINK', channel: 'SMS', status: 'QUEUED', error: null, createdAt: ago(180_000), sentAt: null, attemptedAt: null },
        { kind: 'AMOUNT_REVEALED', channel: 'WHATSAPP', status: 'FAILED', error: 'y', createdAt: ago(1000), sentAt: null, attemptedAt: null },
      ],
      NOW,
    );
    expect(d).toEqual([
      // No receipt ⇒ accepted by MSG91 but no delivery report — never "delivered".
      expect.objectContaining({ channel: 'WHATSAPP', status: 'SENT_UNTRACKED', neverSent: false, problem: false }),
      expect.objectContaining({ channel: 'SMS', status: 'NEVER_SENT', neverSent: true, problem: true }),
    ]);
  });
  it('a recent QUEUED row is still "sending", not a problem', () => {
    const d = dOf([{ kind: 'LINK', channel: 'SMS', status: 'QUEUED', error: null, createdAt: ago(10_000), sentAt: null, attemptedAt: null }], NOW);
    expect(d[0]).toMatchObject({ status: 'QUEUED', neverSent: false, problem: false });
  });
  it('applies the delivery receipt: delivered / waiting / NOT delivered (a problem, with the reason)', () => {
    const row = (channel: string, receiptId: string) => ({
      kind: 'LINK', channel, status: 'SENT', error: null, createdAt: ago(60_000), sentAt: ago(59_000), attemptedAt: ago(60_000), receiptId,
    });
    const receipts = new Map([
      ['rw', { status: 'READ', failureReason: null }],
      ['rs', { status: 'FAILED', failureReason: 'DLT template mismatch' }],
    ]);
    const d = dOf([row('WHATSAPP', 'rw'), row('SMS', 'rs')], NOW, receipts);
    expect(d[0]).toMatchObject({ channel: 'WHATSAPP', status: 'READ', problem: false, deliveryFailed: false });
    expect(d[1]).toMatchObject({ channel: 'SMS', status: 'FAILED', problem: true, deliveryFailed: true, error: 'Not delivered: DLT template mismatch' });
    const waiting = dOf([row('SMS', 'rq')], NOW, new Map([['rq', { status: 'SENT', failureReason: null }]]));
    expect(waiting[0]).toMatchObject({ status: 'SENT', problem: false });
  });
  it('a receipt still QUEUED/SENT more than 24 h after sentAt ⇒ NO_REPORT, a problem', () => {
    const old = { kind: 'LINK', channel: 'SMS', status: 'SENT', error: null, createdAt: ago(25 * 3_600_000), sentAt: ago(25 * 3_600_000), attemptedAt: null, receiptId: 'rq' };
    const d = dOf([old], NOW, new Map([['rq', { status: 'SENT', failureReason: null }]]));
    expect(d[0]).toMatchObject({ status: 'NO_REPORT', problem: true, deliveryFailed: false });
  });
  it('receipt gone ⇒ SENT_REPORT_GONE (not a problem); persisted "Not delivered" stays a problem', () => {
    const base = { kind: 'LINK', channel: 'SMS', error: null, createdAt: ago(60_000), sentAt: ago(59_000), attemptedAt: null, receiptId: 'gone' };
    expect(dOf([{ ...base, status: 'SENT' }], NOW)[0]).toMatchObject({ status: 'SENT_REPORT_GONE', problem: false });
    expect(dOf([{ ...base, status: 'FAILED', error: 'Not delivered: blocked' }], NOW)[0]).toMatchObject({
      status: 'FAILED',
      problem: true,
      deliveryFailed: true,
    });
  });
});
describe('deliveryOf — only messages that carried the CURRENT link (owner 2026-12-07: resend on one channel)', () => {
  const OLD = 'hash-old';
  const NEW = 'hash-new';
  const msg = (channel: string, hash: unknown, over: Partial<MessageIn> = {}): MessageIn => ({
    kind: 'LINK', channel, status: 'SENT', error: null, createdAt: ago(600_000), sentAt: ago(599_000), attemptedAt: ago(600_000),
    receiptId: null, bodyVarsRef: hash === undefined ? {} : { redemptionId: 'r1', linkTokenHash: hash, kind: 'link' }, ...over,
  });

  it('SMS-only resend: the earlier WhatsApp message (old link, even DELIVERED) is ignored — WhatsApp is left out', () => {
    const receipts = new Map([['rw', { status: 'DELIVERED', failureReason: null }]]);
    const d = deliveryOf(
      [
        msg('WHATSAPP', OLD, { receiptId: 'rw' }),
        msg('SMS', OLD, { status: 'FAILED', error: 'DLT refused' }),
        msg('SMS', NEW, { kind: 'LINK_RESEND', createdAt: ago(10_000), sentAt: ago(9_000), attemptedAt: ago(10_000) }),
      ],
      NOW,
      receipts,
      NEW,
    );
    expect(d).toEqual([expect.objectContaining({ channel: 'SMS', status: 'SENT_UNTRACKED', problem: false })]);
  });

  it('a "both" resend: both channels come from the NEW link, never the old FAILED rows', () => {
    const d = deliveryOf(
      [
        msg('WHATSAPP', OLD, { status: 'FAILED', error: 'x' }),
        msg('SMS', OLD, { status: 'FAILED', error: 'y' }),
        msg('WHATSAPP', NEW, { kind: 'LINK_RESEND', createdAt: ago(5_000), receiptId: 'rw' }),
        msg('SMS', NEW, { kind: 'LINK_RESEND', createdAt: ago(5_000), receiptId: 'rs' }),
      ],
      NOW,
      new Map([
        ['rw', { status: 'READ', failureReason: null }],
        ['rs', { status: 'SENT', failureReason: null }],
      ]),
      NEW,
    );
    expect(d).toEqual([
      expect.objectContaining({ channel: 'WHATSAPP', status: 'READ', problem: false }),
      expect.objectContaining({ channel: 'SMS', status: 'SENT', problem: false }),
    ]);
  });

  it('untracked sends (no receipt) on the current link read SENT_UNTRACKED; an old-link untracked row is ignored', () => {
    const d = deliveryOf([msg('WHATSAPP', OLD), msg('SMS', NEW, { createdAt: ago(1_000) })], NOW, new Map(), NEW);
    expect(d).toEqual([expect.objectContaining({ channel: 'SMS', status: 'SENT_UNTRACKED', problem: false })]);
  });

  it('newer message for an OLD link never wins over the current one (order by time is not enough)', () => {
    const d = deliveryOf([msg('SMS', NEW, { createdAt: ago(60_000) }), msg('SMS', OLD, { status: 'FAILED', error: 'z', createdAt: ago(1_000) })], NOW, new Map(), NEW);
    expect(d).toEqual([expect.objectContaining({ channel: 'SMS', status: 'SENT_UNTRACKED' })]);
  });

  it('Gifsy "Get link" (rotation, no message) ⇒ no channel carries the current link ⇒ empty', () => {
    expect(deliveryOf([msg('WHATSAPP', OLD), msg('SMS', OLD)], NOW, new Map(), NEW)).toEqual([]);
  });

  it('carriesCurrentLink: exact hash only; missing / malformed bodyVarsRef never counts', () => {
    expect(carriesCurrentLink({ linkTokenHash: NEW }, NEW)).toBe(true);
    expect(carriesCurrentLink({ linkTokenHash: OLD }, NEW)).toBe(false);
    expect(carriesCurrentLink({}, NEW)).toBe(false);
    expect(carriesCurrentLink(null, NEW)).toBe(false);
    expect(carriesCurrentLink([NEW], NEW)).toBe(false);
    expect(carriesCurrentLink('x', NEW)).toBe(false);
  });
});


describe('countMessages — failed / never sent from the latest message of each (redemption, channel, kind group)', () => {
  it('counts FAILED + NOT_CONFIGURED + INVALID_RECIPIENT as failed; old QUEUED as never sent; recent QUEUED as sending', () => {
    const c = countMessages(
      [
        { kind: 'LINK', channel: 'WHATSAPP', status: 'FAILED', createdAt: ago(1000) },
        { kind: 'LINK_RESEND', channel: 'SMS', status: 'NOT_CONFIGURED', createdAt: ago(1000) },
        { kind: 'AMOUNT_REVEALED', channel: 'WHATSAPP', status: 'INVALID_RECIPIENT', createdAt: ago(1000) },
        { kind: 'LINK', channel: 'SMS', status: 'QUEUED', createdAt: ago(300_000) },
        { kind: 'LINK', channel: 'WHATSAPP', status: 'QUEUED', createdAt: ago(5_000) },
        { kind: 'LINK', channel: 'WHATSAPP', status: 'SENT', createdAt: ago(5_000) },
      ],
      NOW,
    );
    const z = { failed: 0, deliveryFailed: 0, neverSent: 0, sending: 0, sent: 0, noReport: 0, untracked: 0, reportGone: 0, delivered: 0 };
    expect(c).toMatchObject({ failed: 3, deliveryFailed: 0, neverSent: 1, sending: 1, sent: 0, untracked: 1, delivered: 0 });
    expect(c.byChannel).toEqual({
      WHATSAPP: { ...z, failed: 2, sending: 1, untracked: 1 },
      SMS: { ...z, failed: 1, neverSent: 1 },
    });
  });
  it('uses the delivery receipt: DELIVERED/READ ⇒ delivered; receipt FAILED ⇒ failed (and deliveryFailed); pending ⇒ waiting; none ⇒ untracked', () => {
    const c = countMessages(
      [
        { kind: 'LINK', channel: 'WHATSAPP', status: 'SENT', createdAt: ago(1000), receiptId: 'a', receiptStatus: 'READ' },
        { kind: 'LINK', channel: 'SMS', status: 'SENT', createdAt: ago(1000), receiptId: 'b', receiptStatus: 'DELIVERED' },
        { kind: 'AMOUNT_REVEALED', channel: 'WHATSAPP', status: 'SENT', createdAt: ago(1000), receiptId: 'c', receiptStatus: 'FAILED' },
        { kind: 'APPROVED', channel: 'WHATSAPP', status: 'SENT', createdAt: ago(1000), receiptId: 'd', receiptStatus: 'SENT' },
        { kind: 'CREDITED', channel: 'WHATSAPP', status: 'SENT', createdAt: ago(1000), receiptId: null, receiptStatus: null },
      ],
      NOW,
    );
    expect(c).toMatchObject({ delivered: 2, failed: 1, deliveryFailed: 1, sent: 1, untracked: 1 });
    expect(c.byChannel.WHATSAPP).toMatchObject({ failed: 1, deliveryFailed: 1, sent: 1, untracked: 1, delivered: 1 });
    expect(c.byChannel.SMS.delivered).toBe(1);
  });
  it('splits "not tracked" from "report expired" and counts "no report after 24 h" as its own problem', () => {
    const c = countMessages(
      [
        { kind: 'LINK', channel: 'WHATSAPP', status: 'SENT', createdAt: ago(25 * 3_600_000), sentAt: ago(25 * 3_600_000), receiptId: 'a', receiptStatus: 'SENT' },
        { kind: 'LINK', channel: 'SMS', status: 'SENT', createdAt: ago(23 * 3_600_000), sentAt: ago(23 * 3_600_000), receiptId: 'b', receiptStatus: 'QUEUED' },
        { kind: 'LINK', channel: 'SMS', status: 'SENT', createdAt: ago(1000), receiptId: 'gone', receiptStatus: null },
        { kind: 'APPROVED', channel: 'WHATSAPP', status: 'SENT', createdAt: ago(30 * 3_600_000), receiptId: 'c', receiptStatus: 'QUEUED' },
      ],
      NOW,
    );
    expect(c).toMatchObject({ noReport: 2, sent: 1, reportGone: 1, untracked: 0, failed: 0 });
    expect(c.link).toMatchObject({ noReport: 1, sent: 1, reportGone: 1 });
    expect(c.other).toMatchObject({ noReport: 1 });
  });
  it('a PERSISTED "Not delivered" row (receipt since deleted) still counts as failed + deliveryFailed', () => {
    const c = countMessages(
      [{ kind: 'LINK', channel: 'SMS', status: 'FAILED', error: 'Not delivered: blocked', createdAt: ago(1000), receiptId: 'gone', receiptStatus: null }],
      NOW,
    );
    expect(c).toMatchObject({ failed: 1, deliveryFailed: 1 });
    expect(c.link).toMatchObject({ failed: 1, deliveryFailed: 1 });
  });
  it('link messages and the other kinds (amount / approved / credited) are counted separately', () => {
    const c = countMessages(
      [
        { kind: 'LINK', channel: 'WHATSAPP', status: 'FAILED', createdAt: ago(1000) },
        { kind: 'LINK_RESEND', channel: 'SMS', status: 'QUEUED', createdAt: ago(300_000) },
        { kind: 'AMOUNT_REVEALED', channel: 'WHATSAPP', status: 'FAILED', createdAt: ago(1000) },
        { kind: 'CREDITED', channel: 'WHATSAPP', status: 'NOT_CONFIGURED', createdAt: ago(1000) },
      ],
      NOW,
    );
    expect(c.failed).toBe(3);
    expect(c.link).toMatchObject({ failed: 1, neverSent: 1 });
    expect(c.other).toMatchObject({ failed: 2, neverSent: 0 });
  });
});

describe('waitingOf — APPROVED / CREDITED messages waiting for their condition (M9)', () => {
  it('approved waits while any card is PENDING; credited waits while an APPROVED card is unpaid; already notified is not waiting', () => {
    const w = waitingOf([
      { pending: 2, approved: 0, settled: 0, paid: 0, approvalNotified: false, creditedNotified: false }, // approved waits
      { pending: 1, approved: 1, settled: 0, paid: 0, approvalNotified: false, creditedNotified: false }, // approved waits
      { pending: 0, approved: 2, settled: 1, paid: 1, approvalNotified: true, creditedNotified: false }, // credited waits (1 unpaid)
      { pending: 0, approved: 2, settled: 2, paid: 1, approvalNotified: true, creditedNotified: false }, // ready to send, not waiting
      { pending: 0, approved: 1, settled: 1, paid: 0, approvalNotified: true, creditedNotified: false }, // only card FAILED — waits for re-payment
      { pending: 0, approved: 0, settled: 0, paid: 0, approvalNotified: false, creditedNotified: false }, // all rejected — nothing to send
      { pending: 0, approved: 1, settled: 0, paid: 0, approvalNotified: true, creditedNotified: true }, // done
    ]);
    expect(w).toEqual({ total: 4, approval: 2, payment: 2, approvalCards: 3, unpaidCards: 2 });
  });
});

// ── ZTMSE phase 1 (owner 2026-12-10): the zonal admin ──────────────────────────────────────────────────────────────
describe('zonal admin (ZONAL_ADMIN / level ZONAL)', () => {
  it('reads as a SALES-kind viewer: amounts masked, no delivery status', () => {
    expect(rules.viewerKindOf('ZONAL_ADMIN', false)).toBe('SALES');
    expect(rules.isZonalRole('ZONAL_ADMIN')).toBe(true);
    expect(rules.isZonalRole('SALES_HO')).toBe(false);
    expect(rules.seesAmounts('SALES')).toBe(false);
    expect(rules.seesDelivery('SALES')).toBe(false);
  });
  it('Excel allowed at the zonal level (its scope is its zone, like a ZNM); other rungs unchanged', () => {
    expect(rules.canExport('SALES', 'ZONAL')).toBe(true);
    expect(rules.canExport('SALES', ' zonal ')).toBe(true);
    expect(rules.canExport('SALES', 'ZNM')).toBe(true);
    expect(rules.canExport('SALES', 'ASM')).toBe(false);
  });
  it('nav: never Redeem / Approvals / Setup; Allocate + Reports always; Card history only with someone in the zone', () => {
    expect(rules.navFor('SALES', { hasTeam: true, canExport: true, zonal: true })).toEqual({
      dashboard: true,
      allocate: true,
      redeem: false,
      transactions: true,
      setup: false,
      reports: true,
      unclaimed: true,
      approvals: false,
      cardHistory: true,
    });
    expect(rules.navFor('SALES', { hasTeam: false, zonal: true, canApprove: true })).toMatchObject({ cardHistory: false, redeem: false, approvals: false, allocate: true });
  });
  it('a ZNM / rep nav is unchanged (zonal absent or false)', () => {
    expect(rules.navFor('SALES', { hasTeam: true, canExport: true, zonal: false })).toEqual(rules.navFor('SALES', { hasTeam: true, canExport: true }));
    expect(rules.navFor('SALES', { hasTeam: true }).redeem).toBe(true);
  });
});
