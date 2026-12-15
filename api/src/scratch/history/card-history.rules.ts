/**
 * Scratch cards — Card History (old app `CardHistory.tsx`, SCRATCH-OLD-VS-NEW-UI.md §7): pure rules, no DB access.
 * TENANT-SCOPED (the service loads every row by the JWT clientId). Unit-tested in card-history.rules.spec.ts.
 *
 *  - stageOf: one plain stage per card (pool → held → with outlet → scratched → approved / rejected → paid / failed).
 *    STAGE_SQL in the service filters by EXACTLY the same rules.
 *  - routesOf: which hops of each allocation / retrieval THIS card took. An allocation is one chain (every hop applies
 *    to every card). A retrieval may store several hop groups back to back (planRetrieval groups cards by their own
 *    stored path), so the card's path is replayed from the pool and the group that fits it is chosen. If no group fits
 *    (legacy rows) the route is reported as unknown — never guessed.
 *  - buildTrail: the full time-ordered trail. Amounts: SALES never receive an unrevealed amount (D1′ scope — the same
 *    rule as reports.rules `maskCards`); HO's approval remark and the payout failure reason are head-office-only
 *    (the same rule as the history Excel, HISTORY_INTERNAL_ONLY_HEADERS).
 */

export type CardStage = 'IN_POOL' | 'HELD' | 'WITH_OUTLET' | 'SCRATCHED' | 'APPROVED' | 'REJECTED' | 'PAID' | 'PAYMENT_FAILED';
export const CARD_STAGES: readonly CardStage[] = ['IN_POOL', 'HELD', 'WITH_OUTLET', 'SCRATCHED', 'APPROVED', 'REJECTED', 'PAID', 'PAYMENT_FAILED'];

export interface StageIn {
  status: string;
  revealedAt: Date | null;
  approvalStatus: string | null;
  payoutStatus: string;
}

/** The card's stage — the latest thing that happened to it. Mirrors the service's STAGE_SQL exactly. */
export function stageOf(c: StageIn): CardStage {
  if (c.payoutStatus === 'PAID') return 'PAID';
  if (c.payoutStatus === 'FAILED') return 'PAYMENT_FAILED';
  if (c.approvalStatus === 'REJECTED') return 'REJECTED';
  if (c.approvalStatus === 'APPROVED') return 'APPROVED';
  if (c.revealedAt != null) return 'SCRATCHED';
  if (c.status === 'ISSUED') return 'WITH_OUTLET';
  if (c.status === 'HELD') return 'HELD';
  return 'IN_POOL';
}

// ── Routes (allocation hops of ONE card) ──────────────────────────────────────────────────────────────────────

export interface HopIn {
  seq: number;
  kind: 'ALLOCATE' | 'RETRIEVE';
  fromSalesUserId: string | null;
  toSalesUserId: string | null;
}

export interface MoveIn {
  id: string;
  kind: 'ALLOCATE' | 'RETRIEVE';
  createdAt: Date;
  actorUserId: string;
  /** ALLOCATE: the giver (null = pool). RETRIEVE: the holder the cards were taken from. */
  fromSalesUserId: string | null;
  /** ALLOCATE: the receiver. RETRIEVE: the person who took them back (null = back to the pool). */
  toSalesUserId: string | null;
  hops: HopIn[];
}

export interface CardRoute {
  moveId: string;
  /** The stops in order: the first hop's start, then each hop's end. null = the campaign pool. */
  stops: Array<string | null>;
  /** false = the stored hops could not be matched to this card (legacy rows) — only the move's from → to is known. */
  known: boolean;
}

/** Apply a hop list to a path; null = the hops do not fit the path. Pure. */
function applyHops(path: string[], hops: HopIn[]): string[] | null {
  const p = [...path];
  for (const h of hops) {
    if (h.kind === 'RETRIEVE') {
      if (!p.length || p[p.length - 1] !== h.fromSalesUserId) return null;
      const above = p.length > 1 ? p[p.length - 2] : null;
      if (h.toSalesUserId !== above) return null;
      p.pop();
    } else if (h.fromSalesUserId === null) {
      if (p.length) return null;
      if (h.toSalesUserId) p.push(h.toSalesUserId);
    } else {
      if (!p.length || p[p.length - 1] !== h.fromSalesUserId) return null;
      if (h.toSalesUserId) p.push(h.toSalesUserId);
    }
  }
  return p;
}

const stopsOf = (hops: HopIn[]): Array<string | null> => (hops.length ? [hops[0].fromSalesUserId, ...hops.map((h) => h.toSalesUserId)] : []);

/** Split a retrieval's hops into the stored groups: each group starts with a RETRIEVE hop FROM the holder. Pure. */
export function retrievalGroups(holderId: string | null, hops: HopIn[]): HopIn[][] {
  const groups: HopIn[][] = [];
  for (const h of [...hops].sort((a, b) => a.seq - b.seq)) {
    if (!groups.length || (h.kind === 'RETRIEVE' && h.fromSalesUserId === holderId)) groups.push([h]);
    else groups[groups.length - 1].push(h);
  }
  return groups;
}

const sameHops = (a: HopIn[], b: HopIn[]) =>
  a.length === b.length && a.every((h, i) => h.kind === b[i].kind && h.fromSalesUserId === b[i].fromSalesUserId && h.toSalesUserId === b[i].toSalesUserId);

/**
 * The route THIS card took in each move (moves in time order). The card starts in the pool with an empty path.
 * Pure — the specs replay real planRetrieval output through it.
 */
export function routesOf(moves: MoveIn[]): CardRoute[] {
  let path: string[] | null = [];
  const out: CardRoute[] = [];
  for (const m of moves) {
    const hops = [...m.hops].sort((a, b) => a.seq - b.seq);
    if (m.kind === 'ALLOCATE') {
      const from = hops[0]?.fromSalesUserId ?? null;
      // One chain — every hop is this card's. A pool allocation resets the path; a manager's extends it.
      path = from === null ? hops.map((h) => h.toSalesUserId!).filter(Boolean) : path ? [...path, ...hops.map((h) => h.toSalesUserId!).filter(Boolean)] : null;
      out.push({ moveId: m.id, stops: stopsOf(hops), known: true });
      continue;
    }
    const groups = retrievalGroups(m.fromSalesUserId, hops);
    let pick: HopIn[] | null = null;
    let next: string[] | null = null;
    if (path) {
      for (const g of groups) {
        const after = applyHops(path, g);
        if (after) {
          pick = g;
          next = after;
          break;
        }
      }
    }
    if (!pick && groups.length > 0 && groups.every((g) => sameHops(g, groups[0]))) {
      // Path unknown (or did not fit) but every group is the same route — that route is certain.
      pick = groups[0];
      next = path ? applyHops(path, pick) : null;
    }
    if (pick) {
      // Back to the pool ⇒ the stored path is empty whatever the hops say (legacy, non-pool cards).
      path = m.toSalesUserId === null ? [] : next;
      out.push({ moveId: m.id, stops: stopsOf(pick), known: true });
    } else {
      path = m.toSalesUserId === null ? [] : null;
      out.push({ moveId: m.id, stops: [m.fromSalesUserId, m.toSalesUserId], known: false });
    }
  }
  return out;
}

// ── The trail ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface PersonRef {
  id: string;
  name: string;
  employeeCode: string | null;
  levelCode: string | null;
  /** The tenant's name for the level (Bajaj: "ZH" for ZNM). */
  levelLabel: string | null;
  removed: boolean;
  /** true = a person outside a SALES viewer's team — name, code and level withheld (owner decision A, 2026-12-07). */
  outside?: boolean;
}

export const OUTSIDE_LABEL = 'Outside your team';
export const OUTSIDE_PERSON: PersonRef = Object.freeze({
  id: '',
  name: OUTSIDE_LABEL,
  employeeCode: null,
  levelCode: null,
  levelLabel: null,
  removed: false,
  outside: true,
}) as PersonRef;

export type TrailEventType =
  | 'CREATED'
  | 'ALLOCATED'
  | 'RETRIEVED'
  | 'REDEEMED'
  | 'LINK_OPENED'
  | 'UPI_GIVEN'
  | 'SCRATCHED'
  | 'APPROVED'
  | 'REJECTED'
  | 'PAYMENT_FILE'
  | 'PAID'
  | 'PAYMENT_FAILED'
  /** A paid card the bank sent back (bank return) — the paid step before it stays in the trail. */
  | 'PAYMENT_RETURNED'
  /** A failed payment later corrected to paid. */
  | 'PAYMENT_CORRECTED'
  /** SALES only: one step standing for everything that happened while the card was outside their team. */
  | 'OUTSIDE_TEAM'
  /** Gifsy deleted the redemption (redemptions-admin): the card went back to the rep — `reason`, `ref`, `returnedTo`. */
  | 'REDEMPTION_DELETED'
  /** Gifsy edited the redemption (mobile / outlet) — `reason`, `ref`, `changes`. */
  | 'REDEMPTION_EDITED';

/** OUTSIDE_TEAM wording: before the team got it · with the managers above the viewer · with another (sibling) team. */
export type OutsideKind = 'BEFORE' | 'MANAGERS' | 'OTHER_TEAM';

export interface TrailEvent {
  type: TrailEventType;
  at: Date;
  /** true = only the DATE is known (the uploaded "paid on" date) — show no time. */
  dateOnly: boolean;
  /** true = show NO date or time (OUTSIDE_TEAM — `at` is only the previous visible step's time, for ordering). */
  noTime?: boolean;
  /** Who did it, in plain words (with level / role); null = the outlet / not recorded. */
  by: string | null;
  /** ALLOCATED / RETRIEVED: from → to (null = the campaign pool) + the stops the card went through. */
  from?: PersonRef | null;
  to?: PersonRef | null;
  route?: Array<PersonRef | null>;
  routeKnown?: boolean;
  /** CREATED: how the batch was made. */
  batch?: { source: string; fileName: string | null };
  /** REDEEMED: the outlet + ref + rep. */
  outlet?: { code: string; name: string | null };
  ref?: string;
  rep?: PersonRef | null;
  /** Paise as a string; null when hidden from this viewer. */
  amountPaise?: string | null;
  amountHidden?: boolean;
  /** APPROVED / REJECTED — head office / Gifsy / MIS only (null for SALES). */
  remark?: string | null;
  /** PAYMENT_FILE: the file shown as PAY-<code>-<seq>. */
  file?: string;
  /** PAID / PAYMENT_FAILED. */
  utr?: string | null;
  /** The uploaded "paid on" day (a Date, or a YYYY-MM-DD day from the payout history). */
  paidOn?: Date | string | null;
  /** PAYMENT_FAILED / PAYMENT_RETURNED / PAYMENT_CORRECTED — head office / Gifsy / MIS only. */
  reason?: string | null;
  /** OUTSIDE_TEAM only. */
  outsideKind?: OutsideKind;
  /** REDEMPTION_DELETED: the rep the card went back to. */
  returnedTo?: PersonRef | null;
  /** REDEMPTION_EDITED: plain change lines ("Mobile 98… → 97…", "Outlet 10001 → 10002"). */
  changes?: string[];
}

/** Tie order when two things carry the same timestamp (they happen in this order). */
const RANK: Record<TrailEventType, number> = {
  CREATED: 0,
  ALLOCATED: 1,
  RETRIEVED: 1,
  REDEEMED: 2,
  LINK_OPENED: 3,
  UPI_GIVEN: 4,
  SCRATCHED: 5,
  APPROVED: 6,
  REJECTED: 6,
  PAYMENT_FILE: 7,
  PAID: 8,
  PAYMENT_FAILED: 8,
  PAYMENT_RETURNED: 8,
  PAYMENT_CORRECTED: 8,
  OUTSIDE_TEAM: 9,
  REDEMPTION_EDITED: 9,
  REDEMPTION_DELETED: 10,
};

/**
 * One Gifsy edit / delete of a redemption this card was in (ScratchRedemptionChange). A DELETE also carries the
 * redemption as it was (`before`), because the card no longer points at it: its REDEEMED step is rebuilt from there.
 */
export interface RedemptionChangeIn {
  at: Date;
  kind: 'DELETE' | 'EDIT';
  reason: string;
  actorId: string;
  redeemedBySalesUserId: string;
  before: {
    ref?: string;
    redeemedAt?: string;
    outlet?: { outletCode?: string; name?: string | null };
    cards?: Array<{ id: string; amountPaise?: string | null; revealedAt?: string | Date | null }>;
  };
  after: { changes?: string[] };
}

/**
 * One payout state change, from the payout import's audit rows (`metadata.source` payout-import / :bank-return /
 * :failed-to-paid-correction). The export membership keeps only the LATEST outcome, so a bank return or a correction
 * overwrites it — the audit rows are the full history.
 */
export interface PayoutHistoryIn {
  at: Date;
  kind: 'PAY' | 'FAIL' | 'RETURN' | 'CORRECT';
  actorId: string | null;
  utr: string | null;
  paidDay: string | null;
  reason: string | null;
  file: string | null;
}

export interface TrailCardIn {
  id: string;
  createdAt: Date;
  amountPaise: bigint | null;
  revealedAt: Date | null;
  approvalStatus: string | null;
  approvedAt: Date | null;
  approvedById: string | null;
  approvalRemark: string | null;
  approvalSubRemark: string | null;
  payoutStatus: string;
  utr: string | null;
  paidAt: Date | null;
  payoutFailureReason: string | null;
  payoutUpdatedById: string | null;
  updatedAt: Date;
  stockBatch: { createdAt: Date; createdById: string; source: string; fileName: string | null };
  redemption: null | {
    ref: string;
    createdAt: Date;
    redeemedByUserId: string;
    redeemedBySalesUserId: string;
    firstOpenedAt: Date | null;
    upiCapturedAt: Date | null;
    outlet: { outletCode: string; name: string | null };
  };
  exportLines: Array<{
    createdAt: Date;
    outcome: string | null;
    outcomeAt: Date | null;
    utr: string | null;
    export: { seq: number; createdById: string };
  }>;
  /** Payout history from the audit rows (empty / absent ⇒ the export memberships are used — legacy rows). */
  payoutHistory?: PayoutHistoryIn[];
  /** Gifsy edits / deletes of redemptions this card was in (redemptions-admin), oldest first. */
  redemptionChanges?: RedemptionChangeIn[];
}

export interface TrailContext {
  /** SALES = false: unrevealed amounts, approval remarks and payout failure reasons never leave the API. */
  internal: boolean;
  campaignCode: string;
  /** SALES only: the viewer's team (me + everyone below, removed included). null = HO / Gifsy / MIS (no hiding). */
  team: Set<string> | null;
  /** SALES only: the managers ABOVE the viewer (their reporting chain) — "Outside your team" vs "another team". */
  above?: Set<string> | null;
  /** The person (unmasked — the trail masks people outside `team` itself). */
  person: (id: string | null) => PersonRef | null;
  /** Who did it, ALREADY masked for SALES by the caller (a sales actor outside the team ⇒ "Outside your team"). */
  actor: (userId: string | null) => string | null;
}

/**
 * The card amount this viewer may see — the SAME rule as reports.rules `maskCards` (D1′ scope): visible to HO / Gifsy /
 * MIS always, to SALES once scratched; `amountHidden` = not visible to this viewer (whether or not a value is drawn).
 */
export function visibleAmount(amountPaise: bigint | null, revealed: boolean, internal: boolean): { amountPaise: string | null; amountHidden: boolean } {
  const visible = internal || revealed;
  return { amountPaise: visible && amountPaise != null ? amountPaise.toString() : null, amountHidden: !visible };
}

const ev = (e: Omit<TrailEvent, 'dateOnly'> & { dateOnly?: boolean }): TrailEvent => ({ dateOnly: false, ...e });

/**
 * Which raw steps a SALES viewer may see. NEUTRAL (card created) — always; MOVE — when the card's own route (or the
 * move's from / to) includes a team member; OUTLET (redeemed … paid) — when the redeeming rep is in the team (the
 * reports rule: SALES see redemptions by their team only).
 */
type Touch = { kind: 'NEUTRAL' } | { kind: 'MOVE'; ids: string[] } | { kind: 'OUTLET'; rep: string };

/** The card's whole trail, oldest first; for SALES, steps outside the team are folded into OUTSIDE_TEAM. Pure. */
export function buildTrail(card: TrailCardIn, moves: MoveIn[], ctx: TrailContext): TrailEvent[] {
  const raw: Array<{ e: TrailEvent; touch: Touch }> = [];
  const push = (e: TrailEvent, touch: Touch) => raw.push({ e, touch });
  push(
    ev({
      type: 'CREATED',
      at: card.stockBatch.createdAt ?? card.createdAt,
      by: ctx.actor(card.stockBatch.createdById),
      // The upload's file name is head-office detail (audit N8).
      batch: { source: card.stockBatch.source, fileName: ctx.internal ? card.stockBatch.fileName : null },
    }),
    { kind: 'NEUTRAL' },
  );

  const sorted = [...moves].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const routes = new Map(routesOf(sorted).map((r) => [r.moveId, r]));
  for (const m of sorted) {
    const r = routes.get(m.id)!;
    const ids = [m.fromSalesUserId, m.toSalesUserId, ...(r.known ? r.stops : [])].filter((x): x is string => !!x);
    push(
      ev({
        type: m.kind === 'ALLOCATE' ? 'ALLOCATED' : 'RETRIEVED',
        at: m.createdAt,
        by: ctx.actor(m.actorUserId),
        from: ctx.person(m.fromSalesUserId),
        to: ctx.person(m.toSalesUserId),
        route: r.stops.map((id) => ctx.person(id)),
        routeKnown: r.known,
      }),
      { kind: 'MOVE', ids },
    );
  }

  const red = card.redemption;
  const outletTouch: Touch = red ? { kind: 'OUTLET', rep: red.redeemedBySalesUserId } : { kind: 'NEUTRAL' };
  if (red) {
    push(
      ev({
        type: 'REDEEMED',
        at: red.createdAt,
        by: ctx.person(red.redeemedBySalesUserId)?.name ?? ctx.actor(red.redeemedByUserId),
        rep: ctx.person(red.redeemedBySalesUserId),
        outlet: { code: red.outlet.outletCode, name: red.outlet.name },
        ref: red.ref,
        // The value is drawn at link-share; SALES see it only once the outlet has scratched the card.
        ...visibleAmount(card.amountPaise, card.revealedAt != null, ctx.internal),
      }),
      outletTouch,
    );
    if (red.firstOpenedAt) push(ev({ type: 'LINK_OPENED', at: red.firstOpenedAt, by: null }), outletTouch);
    if (red.upiCapturedAt) push(ev({ type: 'UPI_GIVEN', at: red.upiCapturedAt, by: null }), outletTouch);
  }
  if (card.revealedAt) {
    push(ev({ type: 'SCRATCHED', at: card.revealedAt, by: null, ...visibleAmount(card.amountPaise, true, ctx.internal) }), outletTouch);
  }
  if ((card.approvalStatus === 'APPROVED' || card.approvalStatus === 'REJECTED') && card.approvedAt) {
    const remark = [card.approvalRemark, card.approvalSubRemark].filter((x) => x && x.trim()).join(' — ') || null;
    push(ev({ type: card.approvalStatus, at: card.approvedAt, by: ctx.actor(card.approvedById), remark: ctx.internal ? remark : null }), outletTouch);
  }

  const lines = [...card.exportLines].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const history = [...(card.payoutHistory ?? [])].sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const l of lines) {
    push(ev({ type: 'PAYMENT_FILE', at: l.createdAt, by: ctx.actor(l.export.createdById), file: `PAY-${ctx.campaignCode}-${l.export.seq}` }), outletTouch);
  }
  if (history.length) {
    // The full payout history (audit S1): paid → returned by the bank → paid again, failed → corrected to paid, …
    for (const h of history) {
      const base = { at: h.at, by: ctx.actor(h.actorId), file: h.file ?? undefined };
      if (h.kind === 'PAY') push(ev({ ...base, type: 'PAID', utr: h.utr, paidOn: h.paidDay }), outletTouch);
      else if (h.kind === 'CORRECT') push(ev({ ...base, type: 'PAYMENT_CORRECTED', utr: h.utr, paidOn: h.paidDay, reason: ctx.internal ? h.reason : null }), outletTouch);
      else if (h.kind === 'RETURN') push(ev({ ...base, type: 'PAYMENT_RETURNED', utr: h.utr, reason: ctx.internal ? h.reason : null }), outletTouch);
      else push(ev({ ...base, type: 'PAYMENT_FAILED', reason: ctx.internal ? h.reason : null }), outletTouch);
    }
  } else {
    // Legacy rows without payout audit history: the memberships' (latest) outcomes.
    let paidShown = false;
    let failedShown = false;
    const lastFailed = [...lines].reverse().find((l) => l.outcome === 'FAILED');
    for (const l of lines) {
      const file = `PAY-${ctx.campaignCode}-${l.export.seq}`;
      if (l.outcome === 'PAID') {
        paidShown = true;
        push(
          ev({
            type: 'PAID',
            at: l.outcomeAt ?? card.paidAt ?? l.createdAt,
            by: ctx.actor(card.payoutUpdatedById),
            file,
            utr: l.utr ?? (card.payoutStatus === 'PAID' ? card.utr : null),
            paidOn: card.payoutStatus === 'PAID' ? card.paidAt : null,
          }),
          outletTouch,
        );
      } else if (l.outcome === 'FAILED') {
        failedShown = true;
        push(
          ev({
            type: 'PAYMENT_FAILED',
            at: l.outcomeAt ?? l.createdAt,
            by: null,
            file,
            utr: l.utr,
            reason: ctx.internal && l === lastFailed && card.payoutStatus === 'FAILED' ? card.payoutFailureReason : null,
          }),
          outletTouch,
        );
      }
    }
    // A payout recorded on the card without a payment-file line (never expected — shown rather than dropped).
    if (card.payoutStatus === 'PAID' && !paidShown) {
      push(
        ev({ type: 'PAID', at: card.paidAt ?? card.updatedAt, dateOnly: card.paidAt != null, by: ctx.actor(card.payoutUpdatedById), utr: card.utr, paidOn: card.paidAt }),
        outletTouch,
      );
    }
    if (card.payoutStatus === 'FAILED' && !failedShown) {
      push(ev({ type: 'PAYMENT_FAILED', at: card.updatedAt, by: ctx.actor(card.payoutUpdatedById), reason: ctx.internal ? card.payoutFailureReason : null }), outletTouch);
    }
  }

  // Gifsy edits / deletes (owner 2026-12-15). A deleted redemption's REDEEMED step is rebuilt from its snapshot (the card
  // no longer points at it); its later steps (scratched / approved) went with it — the delete step says so.
  for (const ch of card.redemptionChanges ?? []) {
    const touch: Touch = { kind: 'OUTLET', rep: ch.redeemedBySalesUserId };
    const ref = ch.before.ref ?? '';
    if (ch.kind === 'DELETE') {
      const snap = ch.before.cards?.find((k) => k.id === card.id);
      const redeemedAt = ch.before.redeemedAt ? new Date(ch.before.redeemedAt) : null;
      if (redeemedAt && !Number.isNaN(redeemedAt.getTime())) {
        const revealed = !!snap?.revealedAt;
        push(
          ev({
            type: 'REDEEMED',
            at: redeemedAt,
            by: ctx.person(ch.redeemedBySalesUserId)?.name ?? null,
            rep: ctx.person(ch.redeemedBySalesUserId),
            outlet: { code: ch.before.outlet?.outletCode ?? '', name: ch.before.outlet?.name ?? null },
            ref,
            ...visibleAmount(snap?.amountPaise ? BigInt(snap.amountPaise) : null, revealed, ctx.internal),
          }),
          touch,
        );
      }
      push(ev({ type: 'REDEMPTION_DELETED', at: ch.at, by: ctx.actor(ch.actorId), reason: ch.reason, ref, returnedTo: ctx.person(ch.redeemedBySalesUserId) }), touch);
    } else {
      push(ev({ type: 'REDEMPTION_EDITED', at: ch.at, by: ctx.actor(ch.actorId), reason: ch.reason, ref, changes: ch.after.changes ?? [] }), touch);
    }
  }

  // Stable: equal timestamps keep the lifecycle order (RANK), then insertion order.
  const ordered = raw
    .map((x, i) => ({ ...x, i }))
    .sort((a, b) => a.e.at.getTime() - b.e.at.getTime() || RANK[a.e.type] - RANK[b.e.type] || a.i - b.i);
  if (!ctx.team) return ordered.map((x) => x.e);
  return scopeTrail(ordered, ctx.team, ctx.above ?? new Set());
}

/** Mask a person outside the team (null = the pool stays the pool). Pure. */
export function maskPerson(p: PersonRef | null | undefined, team: Set<string>): PersonRef | null {
  if (!p) return null;
  return team.has(p.id) ? p : OUTSIDE_PERSON;
}

/**
 * Owner decision A (2026-12-07): a SALES viewer sees the steps that touch their team; each run of steps while the card
 * was outside the team becomes ONE OUTSIDE_TEAM step, worded by `outsideKind`: BEFORE ("Before it reached your team"),
 * MANAGERS (only the managers above the viewer / the pool were involved — "Outside your team") or OTHER_TEAM ("Moved to
 * another team"). The step carries NO time of its own (audit B1 — the hidden step's time would tell when another team
 * acted): `at` is the previous visible step's time, only for ordering, and `noTime` tells the screen to show none.
 * If the card comes back, the in-team steps show again. People outside the team inside a visible step are shown as
 * "Outside your team". Pure.
 */
function scopeTrail(ordered: Array<{ e: TrailEvent; touch: Touch }>, team: Set<string>, above: Set<string>): TrailEvent[] {
  const out: TrailEvent[] = [];
  let touched = false;
  let run: { touch: Touch[]; afterTeam: boolean } | null = null;
  let lastAt: Date | null = null;
  const flush = () => {
    if (!run) return;
    const managersOnly = run.touch.every((t) => t.kind === 'MOVE' && t.ids.every((id) => above.has(id)));
    const outsideKind: OutsideKind = !run.afterTeam ? 'BEFORE' : managersOnly ? 'MANAGERS' : 'OTHER_TEAM';
    out.push(ev({ type: 'OUTSIDE_TEAM', at: lastAt ?? new Date(0), noTime: true, by: null, outsideKind }));
    run = null;
  };
  for (const { e, touch } of ordered) {
    const visible =
      touch.kind === 'NEUTRAL' || (touch.kind === 'MOVE' ? touch.ids.some((id) => team.has(id)) : team.has(touch.rep));
    if (!visible) {
      if (!run) run = { touch: [], afterTeam: touched };
      run.touch.push(touch);
      continue;
    }
    flush();
    if (touch.kind !== 'NEUTRAL') touched = true;
    const m: TrailEvent = { ...e };
    if ('from' in e) m.from = maskPerson(e.from, team);
    if ('to' in e) m.to = maskPerson(e.to, team);
    if (e.route) m.route = e.route.map((p) => maskPerson(p, team));
    if ('rep' in e) m.rep = maskPerson(e.rep, team);
    out.push(m);
    lastAt = e.at;
  }
  flush();
  return out;
}

/**
 * SALES list / summary rule: is the card with the team NOW? In the pool (nobody's), held by a team member, or with an
 * outlet through a team member's redemption. Otherwise the row shows "With another team" and nothing else. Pure.
 */
export function inTeamNow(c: { status: string; holderSalesUserId: string | null; repSalesUserId: string | null }, team: Set<string>): boolean {
  if (c.status === 'IN_POOL') return true;
  if (c.status === 'HELD') return !!c.holderSalesUserId && team.has(c.holderSalesUserId);
  return !!c.repSalesUserId && team.has(c.repSalesUserId);
}

/** SALES list rule: the card is held by one of the managers ABOVE the viewer ("Outside your team", not another team). */
export function withManagersNow(c: { status: string; holderSalesUserId: string | null }, above: Set<string>): boolean {
  return c.status === 'HELD' && !!c.holderSalesUserId && above.has(c.holderSalesUserId);
}
