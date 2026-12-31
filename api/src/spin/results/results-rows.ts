/**
 * Spin-the-Wheel results — what each kind of viewer receives (SPIN-WHEEL-MODULE-PLAN.md §3). Every reply row is built field
 * by field here, so a new column can never reach a role by accident. The spec pins the exact keys per role.
 *
 *   FIELD   (sales, zonal admin)     outlet, spins, win, claim progress
 *   CLIENT  (client admin, MIS)      + email, cases, gift value, winner's name and address, why a delivery failed
 *   GIFSY                            + PAN number, win chances, forced losses, loss reasons
 */
import type { Prisma, SpinClaimStatus } from '@prisma/client';
import { effectiveClaimStatus, entryMobile, recheckNeeded, SPIN_OUTLET_LINKS, type SpinCampaignTimes } from '../core';
import { hidePan } from '../play/play-rules';
import { activeAssignment, type SpinResultsScope } from './results-scope';

const PERSON = { select: { id: true, employeeCode: true, user: { select: { name: true } } } } as const;

/** One query for a whole page (Prisma batches the relations), so no list runs a query per row. */
export const entrySelect = (clientId: string) =>
  ({
    id: true,
    clientId: true,
    outletCode: true,
    outletId: true,
    name: true,
    mobile: true,
    tierId: true,
    zoneName: true,
    state: true,
    email: true,
    casesPurchased: true,
    spinsTotal: true,
    spinsUsed: true,
    winChanceBp: true,
    employeeCode: true,
    tier: { select: { name: true } },
    salesUser: { select: { ...PERSON.select, clientId: true, deletedAt: true } },
    outlet: {
      select: {
        ...SPIN_OUTLET_LINKS,
        salesAssignments: {
          where: activeAssignment(clientId),
          orderBy: [{ assignedAt: 'asc' as const }, { id: 'asc' as const }],
          select: { salesUser: PERSON },
        },
      },
    },
    _count: { select: { plays: { where: { forcedLoss: true } } } },
    win: {
      select: {
        id: true,
        wonAt: true,
        claimStatus: true,
        fulfilmentStatus: true,
        prizeName: true,
        prizeValuePaise: true,
        chosenAt: true,
        submittedAt: true,
        checkedAt: true,
        sentBackAt: true,
        sentBackReason: true,
        cancelledAt: true,
        cancelReason: true,
        claimantName: true,
        address: true,
        city: true,
        state: true,
        pincode: true,
        panNumber: true,
        panImageKey: true,
        panSource: true,
        detailsSource: true,
        piiPurgedAt: true,
      },
    },
  }) satisfies Prisma.SpinEntrySelect;

export type EntryIn = Prisma.SpinEntryGetPayload<{ select: ReturnType<typeof entrySelect> }>;
export type WinIn = NonNullable<EntryIn['win']>;

/** What the shaping needs besides the row. `now` is read once per request. */
export interface RowContext {
  scope: SpinResultsScope;
  campaign: SpinCampaignTimes;
  now: Date;
}

/** The employee this outlet belongs to, by the same rule as the visibility filter. Never names someone outside the caller's team. */
function salesPersonOf(e: EntryIn, scope: SpinResultsScope) {
  const assigned = (e.outlet?.salesAssignments ?? []).map((a) => a.salesUser);
  const uploaded = e.salesUser && e.salesUser.deletedAt == null && e.salesUser.clientId === scope.clientId ? [e.salesUser] : [];
  const from = assigned.length ? assigned : uploaded;
  const person = from.find((p) => !scope.members || scope.members.has(p.id));
  if (!person) return null;
  return { id: person.id, name: person.user.name, employeeCode: person.employeeCode, mappedBy: assigned.length ? ('OUTLET' as const) : ('UPLOAD' as const) };
}

const cases = (e: EntryIn) => (e.casesPurchased == null ? null : Number(e.casesPurchased));
export const statusOf = (w: Pick<WinIn, 'claimStatus'>, c: RowContext): SpinClaimStatus => effectiveClaimStatus(w.claimStatus, c.campaign, c.now);

function identity(e: EntryIn, c: RowContext) {
  const current = entryMobile(e);
  return {
    entryId: e.id,
    outletCode: e.outletCode,
    name: e.name,
    /** The mobile that receives the OTP now; empty when nobody can sign in, with the reason (staff only). */
    mobile: current.state === 'BLOCKED' ? '' : current.mobile,
    mobileProblem: current.state === 'BLOCKED' ? current.reason : null,
    linked: e.outletId != null,
    tier: { id: e.tierId, name: e.tier.name },
    zoneName: e.zoneName,
    state: e.state,
    salesPerson: salesPersonOf(e, c.scope),
  };
}

export function outletRow(e: EntryIn, c: RowContext) {
  const { kind } = c.scope;
  return {
    ...identity(e, c),
    spinsTotal: e.spinsTotal,
    spinsUsed: e.spinsUsed,
    spinsUnused: e.spinsTotal - e.spinsUsed,
    won: e.win != null,
    claimStatus: e.win ? statusOf(e.win, c) : null,
    prizeName: e.win?.prizeName ?? null,
    fulfilmentStatus: e.win?.fulfilmentStatus ?? null,
    ...(kind === 'FIELD' ? {} : { email: e.email, casesPurchased: cases(e), employeeCode: e.employeeCode }),
    ...(kind === 'GIFSY' ? { ownWinChanceBp: e.winChanceBp, forcedLosses: e._count.plays } : {}),
  };
}

/** Claim progress of one win. */
export function claimOf(w: WinIn, c: RowContext) {
  const { kind } = c.scope;
  const claimStatus = statusOf(w, c);
  // Free text typed by Gifsy could quote a PAN; only Gifsy may read one.
  const reason = (text: string | null) => (kind === 'GIFSY' ? text : text && hidePan(text));
  return {
    winId: w.id,
    claimStatus,
    fulfilmentStatus: w.fulfilmentStatus,
    prizeName: w.prizeName,
    wonAt: w.wonAt,
    chosenAt: w.chosenAt,
    submittedAt: w.submittedAt,
    checkedAt: w.checkedAt,
    // Only while it applies: a corrected claim keeps the old text in the database.
    sentBackAt: claimStatus === 'SENT_BACK' ? w.sentBackAt : null,
    sentBackReason: claimStatus === 'SENT_BACK' ? reason(w.sentBackReason) : null,
    cancelledAt: w.cancelledAt,
    cancelReason: reason(w.cancelReason),
    ...(kind === 'FIELD'
      ? {}
      : {
          prizeValuePaise: w.prizeValuePaise == null ? null : w.prizeValuePaise.toString(),
          claimantName: w.claimantName,
          address: w.address,
          city: w.city,
          addressState: w.state,
          pincode: w.pincode,
        }),
    ...(kind === 'GIFSY'
      ? {
          panNumber: w.panNumber,
          hasPanPhoto: w.panImageKey != null,
          panSource: w.panSource,
          detailsSource: w.detailsSource,
          panRemovedAt: w.piiPurgedAt,
          recheckNeeded: recheckNeeded(w),
        }
      : {}),
  };
}

export function winnerRow(e: EntryIn & { win: WinIn }, c: RowContext) {
  return {
    ...identity(e, c),
    ...claimOf(e.win, c),
    ...(c.scope.kind === 'FIELD' ? {} : { email: e.email, casesPurchased: cases(e) }),
  };
}

export const PLAY_SELECT = { seq: true, result: true, playedAt: true, forcedLoss: true, lossReason: true, chanceBp: true, door: true } satisfies Prisma.SpinPlaySelect;
export type PlayIn = Prisma.SpinPlayGetPayload<{ select: typeof PLAY_SELECT }>;

export function playRow(p: PlayIn, scope: SpinResultsScope) {
  return {
    spinNo: p.seq,
    result: p.result,
    playedAt: p.playedAt,
    ...(scope.kind === 'GIFSY' ? { forcedLoss: p.forcedLoss, lossReason: p.lossReason, winChanceBp: p.chanceBp, door: p.door } : {}),
  };
}

export const DISPATCH_SELECT = {
  winId: true,
  attemptNo: true,
  courier: true,
  trackingNumber: true,
  dispatchedAt: true,
  outcome: true,
  outcomeAt: true,
  outcomeNote: true,
  failedParcel: true,
} satisfies Prisma.SpinDispatchSelect;
export type DispatchIn = Prisma.SpinDispatchGetPayload<{ select: typeof DISPATCH_SELECT }>;

export function deliveryRow(d: DispatchIn, scope: SpinResultsScope) {
  const { kind } = scope;
  // Typed by Gifsy, so it could quote a PAN. A client gets the reason of a failure, not a remark on a delivered parcel.
  const forClient = d.outcome === 'FAILED' && d.outcomeNote ? hidePan(d.outcomeNote) : null;
  return {
    attemptNo: d.attemptNo,
    courier: d.courier,
    trackingNumber: d.trackingNumber,
    dispatchedAt: d.dispatchedAt,
    outcome: d.outcome,
    outcomeAt: d.outcomeAt,
    ...(kind === 'FIELD' ? {} : { outcomeNote: kind === 'GIFSY' ? d.outcomeNote : forClient, failedParcel: d.failedParcel }),
  };
}
