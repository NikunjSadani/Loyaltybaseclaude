/**
 * WP-W7 — pure rules for the staff screens: who is calling (viewer kind), which nav items apply, who sees amounts
 * (D1′ scope: SALES never see an unrevealed amount), who may download Excel (OQ-19: SALES only at ZNM / NSM),
 * transaction scopes, card masking, delivery state per channel, the message counters (failed / never sent) and the
 * "waiting" counter for the APPROVED / CREDITED messages (M9).
 */
import {
  canExport,
  countMessages,
  deliveryOf,
  maskCards,
  navFor,
  resolveScope,
  ScopeError,
  seesAmounts,
  viewerKindOf,
  waitingOf,
} from './reports.rules';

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
  it('SALES: Allocate only with someone below them; Redeem always; no Setup', () => {
    expect(navFor('SALES', { hasTeam: true })).toEqual({ dashboard: true, allocate: true, redeem: true, transactions: true, setup: false });
    expect(navFor('SALES', { hasTeam: false })).toEqual({ dashboard: true, allocate: false, redeem: true, transactions: true, setup: false });
  });
  it('HO: Allocate (pool operator), no Redeem; Gifsy also Setup; MIS read-only = Dashboard + Transactions', () => {
    expect(navFor('HO', { hasTeam: false })).toEqual({ dashboard: true, allocate: true, redeem: false, transactions: true, setup: false });
    expect(navFor('GIFSY', { hasTeam: false })).toEqual({ dashboard: true, allocate: true, redeem: false, transactions: true, setup: true });
    expect(navFor('MIS', { hasTeam: true })).toEqual({ dashboard: true, allocate: false, redeem: false, transactions: true, setup: false });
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
  it('picks the newest link message per channel; QUEUED older than 2 min = NEVER_SENT', () => {
    const d = deliveryOf(
      [
        { kind: 'LINK', channel: 'WHATSAPP', status: 'FAILED', error: 'x', createdAt: ago(600_000), sentAt: null, attemptedAt: ago(600_000) },
        { kind: 'LINK_RESEND', channel: 'WHATSAPP', status: 'SENT', error: null, createdAt: ago(60_000), sentAt: ago(59_000), attemptedAt: ago(60_000) },
        { kind: 'LINK', channel: 'SMS', status: 'QUEUED', error: null, createdAt: ago(180_000), sentAt: null, attemptedAt: null },
        { kind: 'AMOUNT_REVEALED', channel: 'WHATSAPP', status: 'FAILED', error: 'y', createdAt: ago(1000), sentAt: null, attemptedAt: null },
      ],
      NOW,
    );
    expect(d).toEqual([
      expect.objectContaining({ channel: 'WHATSAPP', status: 'SENT', neverSent: false, problem: false }),
      expect.objectContaining({ channel: 'SMS', status: 'NEVER_SENT', neverSent: true, problem: true }),
    ]);
  });
  it('a recent QUEUED row is still "sending", not a problem', () => {
    const d = deliveryOf([{ kind: 'LINK', channel: 'SMS', status: 'QUEUED', error: null, createdAt: ago(10_000), sentAt: null, attemptedAt: null }], NOW);
    expect(d[0]).toMatchObject({ status: 'QUEUED', neverSent: false, problem: false });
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
    expect(c).toEqual({
      failed: 3,
      neverSent: 1,
      sending: 1,
      sent: 1,
      byChannel: {
        WHATSAPP: { failed: 2, neverSent: 0, sending: 1, sent: 1 },
        SMS: { failed: 1, neverSent: 1, sending: 0, sent: 0 },
      },
    });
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
