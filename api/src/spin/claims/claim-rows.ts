/** Plan §15: what a claim looks like to Gifsy, built field by field. It holds the PAN, so only Gifsy routes may send it. */
import type { Prisma, SpinClaimStatus, SpinFailedParcel } from '@prisma/client';
import {
  checkClaimStep,
  checkFulfilmentStep,
  effectiveClaimStatus,
  entryMobile,
  missingClaimDetails,
  recheckNeeded,
  refuse,
  SPIN_ENTRY_LINKS,
  storedClaimStatusesFor,
  type RuleCheck,
  type SpinCampaignTimes,
  type SpinClaimDetails,
  type SpinFulfilmentAction,
} from '../core';
import { checkEditParcel, checkUndoOutcome } from '../delivery/delivery-rules';
import { claimFileView, filesOfWin, WIN_FILES_SELECT } from './claim-files';

export const CLAIM_VIEWS = ['TO_CHECK', 'WAITING_OUTLET', 'TO_SEND', 'ON_THE_WAY', 'FAILED', 'DELIVERED', 'NO_GIFT_CHOSEN', 'FORFEITED', 'CANCELLED', 'ALL'] as const;
export type ClaimView = (typeof CLAIM_VIEWS)[number];

/** A failed parcel nobody has marked as returned or lost. Only the latest one can be: a re-send needs the answer first. */
export const UNDECIDED_PARCEL = { outcome: 'FAILED', failedParcel: null } satisfies Prisma.SpinDispatchWhereInput;

/** The claims of one view. Add client, campaign and the screen's filters. */
export function viewWhere(view: ClaimView, campaign: SpinCampaignTimes, now: Date): Prisma.SpinWinWhereInput {
  const claim = (...wanted: Parameters<typeof storedClaimStatusesFor>[0][]) => ({ in: wanted.flatMap((s) => storedClaimStatusesFor(s, campaign, now)) });
  switch (view) {
    case 'TO_CHECK':
      return { claimStatus: claim('SUBMITTED') };
    case 'WAITING_OUTLET':
      return { claimStatus: claim('CHOSEN', 'SENT_BACK') };
    case 'TO_SEND':
      return { claimStatus: 'CHECKED', OR: [{ fulfilmentStatus: 'NOT_SENT' }, { fulfilmentStatus: 'FAILED', dispatches: { none: UNDECIDED_PARCEL } }] };
    case 'ON_THE_WAY':
      return { claimStatus: 'CHECKED', fulfilmentStatus: 'DISPATCHED' };
    case 'FAILED':
      return { claimStatus: 'CHECKED', fulfilmentStatus: 'FAILED', dispatches: { some: UNDECIDED_PARCEL } };
    case 'DELIVERED':
      return { claimStatus: 'CHECKED', fulfilmentStatus: 'DELIVERED' };
    case 'NO_GIFT_CHOSEN':
      return { claimStatus: claim('WON') };
    case 'FORFEITED':
      return { claimStatus: claim('FORFEITED') };
    case 'CANCELLED':
      return { claimStatus: 'CANCELLED' };
    case 'ALL':
      return {};
  }
}

const DISPATCH_ROW_SELECT = {
  id: true,
  attemptNo: true,
  isReplacement: true,
  courier: true,
  trackingNumber: true,
  dispatchedAt: true,
  recipientName: true,
  recipientMobile: true,
  recipientAddress: true,
  recipientCity: true,
  recipientState: true,
  recipientPincode: true,
  outcome: true,
  outcomeAt: true,
  outcomeNote: true,
  failedParcel: true,
  prize: { select: { name: true } },
} satisfies Prisma.SpinDispatchSelect;

/** One parcel. Its proofs are in the claim's `files`. */
export function dispatchRow({ prize, ...d }: Prisma.SpinDispatchGetPayload<{ select: typeof DISPATCH_ROW_SELECT }>) {
  return {
    id: d.id,
    attemptNo: d.attemptNo,
    giftName: prize.name,
    isReplacement: d.isReplacement,
    courier: d.courier,
    trackingNumber: d.trackingNumber,
    dispatchedAt: d.dispatchedAt,
    recipientName: d.recipientName,
    recipientMobile: d.recipientMobile,
    recipientAddress: d.recipientAddress,
    recipientCity: d.recipientCity,
    recipientState: d.recipientState,
    recipientPincode: d.recipientPincode,
    outcome: d.outcome,
    outcomeAt: d.outcomeAt,
    outcomeNote: d.outcomeNote,
    failedParcel: d.failedParcel,
  };
}

/** Load a win with this for `claimRow`. */
export const CLAIM_ROW_SELECT = {
  id: true,
  version: true,
  entryId: true,
  tierName: true,
  zoneName: true,
  prizeName: true,
  claimStatus: true,
  fulfilmentStatus: true,
  claimantName: true,
  wonAt: true,
  submittedAt: true,
  checkedAt: true,
  detailsSource: true,
  entry: { select: { clientId: true, outletId: true, outletCode: true, name: true, mobile: true, ...SPIN_ENTRY_LINKS } },
  dispatches: { orderBy: { attemptNo: 'desc' }, take: 1, select: { courier: true, trackingNumber: true, dispatchedAt: true } },
  messages: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { kind: true, status: true } },
} satisfies Prisma.SpinWinSelect;
type RowIn = Omit<Prisma.SpinWinGetPayload<{ select: typeof CLAIM_ROW_SELECT }>, 'dispatches'>;
type LatestParcel = { courier: string | null; trackingNumber: string | null; dispatchedAt: Date } | undefined;

export function claimRow(w: RowIn, latest: LatestParcel, campaign: SpinCampaignTimes, now: Date) {
  const current = entryMobile(w.entry);
  return {
    winId: w.id,
    version: w.version,
    entryId: w.entryId,
    outletCode: w.entry.outletCode,
    outletName: w.entry.name,
    /** Empty when nobody can act for the outlet now; `mobileProblem` says why. */
    mobile: current.state === 'BLOCKED' ? '' : current.mobile,
    mobileProblem: current.state === 'BLOCKED' ? current.reason : null,
    tierName: w.tierName,
    zoneName: w.zoneName,
    giftName: w.prizeName,
    claimStatus: effectiveClaimStatus(w.claimStatus, campaign, now),
    fulfilmentStatus: w.fulfilmentStatus,
    claimantName: w.claimantName,
    wonAt: w.wonAt,
    submittedAt: w.submittedAt,
    checkedAt: w.checkedAt,
    detailsSource: w.detailsSource,
    recheckNeeded: recheckNeeded(w),
    courier: latest?.courier ?? null,
    trackingNumber: latest?.trackingNumber ?? null,
    dispatchedAt: latest?.dispatchedAt ?? null,
    lastMessage: w.messages[0] ?? null,
  };
}

export const CLAIM_DETAIL_SELECT = {
  ...CLAIM_ROW_SELECT,
  ...WIN_FILES_SELECT,
  campaignId: true,
  tierId: true,
  prizeId: true,
  prizeValuePaise: true,
  address: true,
  city: true,
  state: true,
  pincode: true,
  panNumber: true,
  panSource: true,
  chosenAt: true,
  sentBackAt: true,
  sentBackReason: true,
  cancelledAt: true,
  cancelReason: true,
  checkedById: true,
  detailsEnteredById: true,
  consentAt: true,
  consentText: true,
  piiPurgedAt: true,
  dispatches: { orderBy: { attemptNo: 'asc' }, select: { ...DISPATCH_ROW_SELECT, proofKeys: true } },
  campaign: { select: { status: true, startAt: true, endAt: true, closedAt: true, taxRecordedAt: true } },
} satisfies Prisma.SpinWinSelect;
export type ClaimDetailIn = Prisma.SpinWinGetPayload<{ select: typeof CLAIM_DETAIL_SELECT }>;

/** What the detail service looks up besides the win itself. */
export interface ClaimDetailExtras {
  nameOf: (userId: string | null) => string | null;
  messages: Record<string, unknown>[];
  /** The outlet's approved KYC PAN can be used for this claim. */
  kycPan: boolean;
  /** For a lost parcel that would be sent again: is there another unit? Null = no other unit is needed. */
  anotherUnit: RuleCheck<object> | null;
}

export function claimDetail(w: ClaimDetailIn, now: Date, { nameOf, messages, kycPan, anotherUnit }: ClaimDetailExtras) {
  const latest = w.dispatches.at(-1);
  const row = claimRow(w, latest, w.campaign, now);
  const sentBack = row.claimStatus === 'SENT_BACK'; // a corrected claim keeps the old text in the database
  return {
    ...row,
    campaignId: w.campaignId,
    /** Of the campaign. */
    endAt: w.campaign.endAt,
    closedAt: w.campaign.closedAt,
    giftValuePaise: w.prizeValuePaise?.toString() ?? null,
    address: w.address,
    city: w.city,
    state: w.state,
    pincode: w.pincode,
    panNumber: w.panNumber,
    panSource: w.panSource,
    /** The clean-up deleted the PAN number and photo then. */
    panRemovedAt: w.piiPurgedAt,
    /** An approved KYC PAN is there to be used (PATCH `useKycPan`). The number is not told here. */
    kycPan: kycPan ? { available: true as const } : null,
    chosenAt: w.chosenAt,
    sentBackAt: sentBack ? w.sentBackAt : null,
    sentBackReason: sentBack ? w.sentBackReason : null,
    cancelledAt: w.cancelledAt,
    cancelReason: w.cancelReason,
    checkedByName: nameOf(w.checkedById),
    detailsEnteredByName: nameOf(w.detailsEnteredById),
    termsAgreedAt: w.consentAt,
    termsText: w.consentText,
    missing: missingClaimDetails(detailsForRules(w)),
    files: filesOfWin(w).map(claimFileView),
    allowed: allowedSteps(w, now, latest, anotherUnit),
    dispatches: w.dispatches.map(dispatchRow),
    messages,
  };
}
export type ClaimDetail = ReturnType<typeof claimDetail>;

/** May Gifsy take the PAN from the outlet's KYC? Only before a submission, and only while the number or the photo is missing. */
export const mayUseKycPan = (w: { claimStatus: SpinClaimStatus; panNumber: string | null; panImageKey: string | null; piiPurgedAt: Date | null }): boolean =>
  (w.claimStatus === 'CHOSEN' || w.claimStatus === 'SENT_BACK') && (!w.panNumber || !w.panImageKey) && !w.piiPurgedAt;

type Purgeable = SpinClaimDetails & { piiPurgedAt: Date | null };
/** The details for the rules: a PAN that the clean-up deleted WAS given, so it never counts as missing. */
export const detailsForRules = <T extends Purgeable>(w: T): T =>
  w.piiPurgedAt ? { ...w, panNumber: w.panNumber ?? 'deleted', panImageKey: w.panImageKey ?? 'deleted' } : w;

/** An edit or check that would be fine, but the PAN it needs was deleted by the clean-up. Any other refusal comes first. */
export const unlessPurged = <T extends object>(w: Pick<Purgeable, 'piiPurgedAt'>, r: RuleCheck<T>): RuleCheck<T> =>
  r.ok && w.piiPurgedAt ? refuse('The PAN details of this claim were deleted after the retention time, so it can no longer be edited or checked.') : r;

/** The real rules, asked with a stand-in for what the person has not typed yet. */
function allowedSteps(w: ClaimDetailIn, now: Date, latest: { failedParcel: SpinFailedParcel | null } | undefined, anotherUnit: RuleCheck<object> | null) {
  const { fulfilmentStatus, campaign } = w;
  const failedParcel = latest?.failedParcel ?? null;
  const base = { claimStatus: w.claimStatus, fulfilmentStatus, campaign, now };
  const typed = 'typed later';
  const filled = { claimantName: typed, address: typed, panNumber: typed, panImageKey: typed };
  const send = (action: SpinFulfilmentAction) =>
    answer(checkFulfilmentStep({ action, claimStatus: effectiveClaimStatus(w.claimStatus, campaign, now), fulfilmentStatus, failedParcel, taxRecorded: campaign.taxRecordedAt != null }));
  const resend = send('RESEND');
  return {
    edit: answer(unlessPurged(w, checkClaimStep({ ...base, action: 'GIFSY_EDIT', details: filled, changed: ['name'], reason: typed }))),
    check: answer(unlessPurged(w, checkClaimStep({ ...base, action: 'GIFSY_CHECK', details: detailsForRules(w) }))),
    sendBack: answer(checkClaimStep({ ...base, action: 'GIFSY_SEND_BACK', reason: typed })),
    cancel: answer(checkClaimStep({ ...base, action: 'GIFSY_CANCEL', reason: typed, failedParcel })),
    dispatch: send('DISPATCH'),
    resend: resend.ok && anotherUnit ? answer(anotherUnit) : resend,
    markDelivered: send('MARK_DELIVERED'),
    markFailed: send('MARK_FAILED'),
    markReturned: send('MARK_RETURNED'),
    markLost: send('MARK_LOST'),
    undoOutcome: answer(checkUndoOutcome({ fulfilmentStatus, failedParcel })),
    editParcel: answer(latest ? checkEditParcel({ claimStatus: w.claimStatus, isLatest: true }) : refuse('No parcel was sent yet.')),
  };
}

const answer = (r: RuleCheck<object>): { ok: boolean; reasons: string[] } => ({ ok: r.ok, reasons: r.ok ? [] : r.reasons });
