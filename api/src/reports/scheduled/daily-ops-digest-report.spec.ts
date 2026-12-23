import * as fs from 'fs';
import * as path from 'path';
import {
  attentionItems,
  buildDailyOpsDigest,
  digestWindow,
  failedSections,
  gifsyWideAttention,
  gifsyWideItems,
  kycPendingBuckets,
  needsAttention,
} from './daily-ops-digest-report';
import type { DigestInput, SectionResult, TenantDigest } from './report.types';

const IST = 330 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
/** Build a UTC-ms instant from an IST wall-clock. */
const ist = (y: number, mo: number, d: number, h = 9, mi = 30) => Date.UTC(y, mo - 1, d, h, mi) - IST;
const ok = <T,>(data: T): SectionResult<T> => ({ ok: true, data });

const zeroBucket = { pending: 0, within: 0, nearing: 0, breached: 0 };

/** A tenant with every section loaded and empty. */
function quietTenant(clientId: string, name: string): TenantDigest {
  return {
    clientId,
    name,
    kyc: ok({
      submitted: 0,
      approved: 0,
      rejected: 0,
      field: { ...zeroBucket },
      gifsy: { ...zeroBucket },
      gifsyFastTracked: 0,
      fieldFastTrackedExcluded: 0,
    }),
    points: ok({ credited: 0, redeemed: 0, expired: 0, negativeWallets: 0 }),
    redemptions: ok({ requested: 0, completed: 0, failed: 0, failedNotRefunded: 0, failedRows: [] }),
    payouts: ok({
      batchesConfirmed: 0,
      batchPoints: 0,
      batchOutlets: 0,
      batchPayoutPaise: 0n,
      creditPaid: 0,
      creditPaidPaise: 0n,
      creditSettledByTds: 0,
      creditSettledByTdsPaise: 0n,
      redemptionPaid: 0,
      redemptionPaidPaise: 0n,
      failedOrReturned: 0,
      awaitingUtr: 0,
      awaitingUtrPaise: 0n,
      openFailedCredit: 0,
      openFailedCreditPaise: 0n,
      openFailedRedemption: 0,
    }),
    messages: ok({ otpFailed: 0, smsFailed: 0, whatsappFailed: 0, broadcastFailed: 0 }),
  };
}

/** Realistic busy tenant (Bajaj-like: Hubble + Sales Import + Visibility). */
function busyTenant(): TenantDigest {
  return {
    clientId: 'bajaj',
    name: 'Bajaj Consumer Care',
    kyc: ok({
      submitted: 46,
      approved: 31,
      rejected: 4,
      field: { pending: 58, within: 30, nearing: 16, breached: 12 },
      gifsy: { pending: 21, within: 18, nearing: 1, breached: 2 },
      gifsyFastTracked: 3,
      fieldFastTrackedExcluded: 0,
    }),
    points: ok({ credited: 184250, redeemed: 96400, expired: 1200, negativeWallets: 5 }),
    redemptions: ok({
      requested: 37,
      completed: 29,
      failed: 3,
      failedNotRefunded: 0,
      failedRows: [
        { outlet: 'Shree Ganesh Traders (BJ-10421)', reward: 'Amazon Pay Voucher ₹500', reason: 'Hubble: insufficient balance' },
        { outlet: 'Maa Durga General Store (BJ-22870)', reward: 'Amazon Pay Voucher ₹1,000', reason: 'Hubble: product unavailable' },
        { outlet: 'Patel & Sons <Wholesale> (BJ-31002)', reward: 'Bank transfer ₹2,000', reason: 'Beneficiary account closed' },
      ],
    }),
    vouchers: ok({ issued: 22, failed: 2, stuckProcessing: 1, needsReconcile: 0 }),
    payouts: ok({
      batchesConfirmed: 2,
      batchPoints: 184250,
      batchOutlets: 412,
      batchPayoutPaise: 1_25_000_00n,
      creditPaid: 412,
      creditPaidPaise: 8_43_500_00n,
      creditSettledByTds: 3,
      creditSettledByTdsPaise: 15_000_00n,
      redemptionPaid: 9,
      redemptionPaidPaise: 18_000_00n,
      failedOrReturned: 3,
      awaitingUtr: 120,
      awaitingUtrPaise: 2_40_000_00n,
      openFailedCredit: 4,
      openFailedCreditPaise: 8_000_00n,
      openFailedRedemption: 0,
    }),
    messages: ok({ otpFailed: 5, smsFailed: 0, whatsappFailed: 3, broadcastFailed: 0 }),
    visibility: ok({ submitted: 140, approved: 118, rejected: 9, pending: 63 }),
    salesImport: ok({
      processed: 1,
      failed: 0,
      failedOpen: 0,
      openMonths: [
        { month: '2026-11', lastAppliedAtMs: ist(2026, 11, 12, 18, 5), targetsChangedSinceApply: true },
        { month: '2026-10', lastAppliedAtMs: ist(2026, 11, 3, 11, 0), targetsChangedSinceApply: false },
      ],
    }),
    billing: ok({
      month: '2026-11',
      kpiLabel: 'Total Sales',
      asOf: '2026-11-12',
      withTarget: 6417,
      notStarted: 1840,
      noTarget: 35,
      notCovered: 0,
      targetsOutsideRoster: 2,
      kycNotApproved: 1290,
    }),
  };
}

/** Gifsy-wide voucher dispersal with problems. */
const busyDispersal = () =>
  ok({ bought: 180, buyFailed: 2, messageFailed: 4, pending: 12, pendingRetryable: 1, buyFailedOpen: 3, messageFailedOpen: 4 });
const zeroDispersal = () =>
  ok({ bought: 0, buyFailed: 0, messageFailed: 0, pending: 0, pendingRetryable: 0, buyFailedOpen: 0, messageFailedOpen: 0 });

const NOW = ist(2026, 11, 13); // Fri 13 Nov 2026, 09:30 IST

function input(tenants: TenantDigest[], extra: Partial<DigestInput> = {}): DigestInput {
  return { window: digestWindow(NOW), dateLabel: '13 Nov 2026', tenants, ...extra };
}

describe('digestWindow', () => {
  it('Tue–Sat: the last 24 h', () => {
    const tue = ist(2026, 11, 17);
    expect(digestWindow(tue)).toEqual({
      startMs: tue - 24 * HOUR,
      endMs: tue,
      label: 'Mon 16 Nov, 09:30 → Tue 17 Nov, 09:30 IST',
    });
    const sat = ist(2026, 11, 14);
    expect(digestWindow(sat).startMs).toBe(sat - 24 * HOUR);
    expect(digestWindow(sat).label).toBe('Fri 13 Nov, 09:30 → Sat 14 Nov, 09:30 IST');
  });

  it('Monday: reaches back to Saturday at the same time (covers Sunday)', () => {
    const mon = ist(2026, 11, 16);
    const w = digestWindow(mon);
    expect(w.startMs).toBe(mon - 48 * HOUR);
    expect(w.label).toBe('Sat 14 Nov, 09:30 → Mon 16 Nov, 09:30 IST');
  });

  it('uses the IST weekday, not the UTC one, at the day boundary', () => {
    // Mon 00:10 IST = Sun 18:40 UTC → still Monday in IST → 48 h.
    const monEarly = ist(2026, 11, 16, 0, 10);
    expect(new Date(monEarly).getUTCDay()).toBe(0);
    expect(digestWindow(monEarly).startMs).toBe(monEarly - 48 * HOUR);
    // Sun 23:50 IST = Sun 18:20 UTC → Sunday → 24 h.
    const sunLate = ist(2026, 11, 15, 23, 50);
    expect(digestWindow(sunLate).startMs).toBe(sunLate - 24 * HOUR);
  });
});

describe('kycPendingBuckets (reuses the two-stage business-hours SLA)', () => {
  const targets = { fieldHrs: 24, gifsyHrs: 96 };
  // Fri 13 Nov 2026 18:00 IST — the business clock counts Mon–Fri, so Thu/Fri submissions age normally.
  const now = ist(2026, 11, 13, 18, 0);

  it('splits field vs Gifsy and within / nearing / breached', () => {
    const rows = [
      { status: 'SUBMITTED', submittedAt: new Date(now - 2 * HOUR) }, // field, 2h → within
      { status: 'PENDING_SO_APPROVAL', submittedAt: new Date(now - 20 * HOUR) }, // field, 20h → nearing (≥18)
      { status: 'PENDING_ASM_APPROVAL', submittedAt: new Date(ist(2026, 11, 9, 9, 0)) }, // field, ~105h → breached
      {
        status: 'PENDING_GIFSY',
        submittedAt: new Date(ist(2026, 11, 2, 9, 0)),
        statusHistory: [{ toStatus: 'PENDING_GIFSY', createdAt: new Date(now - 3 * HOUR) }],
      }, // gifsy, 3h → within
      { status: 'APPROVED', submittedAt: new Date(now - 3 * HOUR) }, // decided → ignored
      { status: 'DRAFT', submittedAt: null }, // none → ignored
    ];
    const { field, gifsy } = kycPendingBuckets(rows, targets, new Set(), now);
    expect(field).toEqual({ pending: 3, within: 1, nearing: 1, breached: 1 });
    expect(gifsy).toEqual({ pending: 1, within: 1, nearing: 0, breached: 0 });
  });

  it('compares UNROUNDED business hours (dashboard rule): 24 h 20 min against a 24 h target is breached', () => {
    // Fri 18:00 − 24h20m of business time = Thu 17:40 (Thu+Fri are business days).
    const rows = [{ status: 'SUBMITTED', submittedAt: new Date(now - (24 * 60 + 20) * 60 * 1000) }];
    // Math.round(24.33) = 24 would have read "not breached" (24 > 24 is false) — the dashboard says breached.
    expect(kycPendingBuckets(rows, targets, new Set(), now).field).toEqual({ pending: 1, within: 0, nearing: 0, breached: 1 });
    // Exactly at the target is still within (age ≤ target), counted as nearing.
    const atTarget = [{ status: 'SUBMITTED', submittedAt: new Date(now - 24 * HOUR) }];
    expect(kycPendingBuckets(atTarget, targets, new Set(), now).field).toEqual({ pending: 1, within: 0, nearing: 1, breached: 0 });
  });

  it('a PENDING_GIFSY row with no Gifsy history ages from submittedAt, else createdAt (dashboard fallback)', () => {
    const rows = [{ status: 'PENDING_GIFSY', submittedAt: null, createdAt: new Date(ist(2026, 11, 2, 9, 0)), statusHistory: [] }];
    expect(kycPendingBuckets(rows, targets, new Set(), now).gifsy.breached).toBe(1);
  });

  it('holidays pause the clock (a holiday-spanning field row is not breached)', () => {
    const rows = [{ status: 'SUBMITTED', submittedAt: new Date(ist(2026, 11, 12, 9, 0)) }]; // Thu 09:00 → Fri 18:00
    expect(kycPendingBuckets(rows, targets, new Set(), now).field.breached).toBe(1); // 33h > 24
    expect(kycPendingBuckets(rows, targets, new Set(['2026-11-12']), now).field.breached).toBe(0);
  });

  const FT_ROW = {
    fromStatus: 'DRAFT',
    toStatus: 'PENDING_GIFSY',
    metadata: { fastTrack: 'GIFSY_REJECT_RESUBMISSION' },
    createdAt: new Date(now - 2 * HOUR),
  };

  it('fast-track: a fast-tracked KYC at Gifsy is on the Gifsy clock and counted as fast-tracked, never a field item', () => {
    const rows = [
      // Submitted long ago (would breach the FIELD SLA if aged from submission) but fast-tracked 2h ago.
      { status: 'PENDING_GIFSY', submittedAt: new Date(ist(2026, 11, 2, 9, 0)), statusHistory: [FT_ROW] },
      // A normal Gifsy row.
      {
        status: 'PENDING_GIFSY',
        submittedAt: new Date(ist(2026, 11, 2, 9, 0)),
        statusHistory: [{ fromStatus: 'PENDING_RSM_APPROVAL', toStatus: 'PENDING_GIFSY', createdAt: new Date(now - HOUR) }],
      },
    ];
    const r = kycPendingBuckets(rows, targets, new Set(), now);
    expect(r.gifsy).toEqual({ pending: 2, within: 2, nearing: 0, breached: 0 });
    expect(r.field).toEqual({ pending: 0, within: 0, nearing: 0, breached: 0 });
    expect(r.gifsyFastTracked).toBe(1);
    expect(r.fieldFastTrackedExcluded).toBe(0);
  });

  it('fast-track: an UNMARKED DRAFT→PENDING_GIFSY edge is not fast-track (marker only, same as the dashboard)', () => {
    const rows = [
      {
        status: 'PENDING_GIFSY',
        submittedAt: new Date(now - 3 * HOUR),
        statusHistory: [{ fromStatus: 'DRAFT', toStatus: 'PENDING_GIFSY', metadata: null, createdAt: new Date(now - HOUR) }],
      },
    ];
    expect(kycPendingBuckets(rows, targets, new Set(), now).gifsyFastTracked).toBe(0);
  });

  it('fast-track: a fast-tracked KYC at a FIELD status is excluded from the field SLA and counted (never silently)', () => {
    const rows = [
      { status: 'PENDING_ASM_APPROVAL', submittedAt: new Date(ist(2026, 11, 2, 9, 0)), statusHistory: [FT_ROW] },
      { status: 'PENDING_ASM_APPROVAL', submittedAt: new Date(ist(2026, 11, 2, 9, 0)) },
    ];
    const r = kycPendingBuckets(rows, targets, new Set(), now);
    expect(r.field).toEqual({ pending: 1, within: 0, nearing: 0, breached: 1 });
    expect(r.fieldFastTrackedExcluded).toBe(1);
  });
});

describe('needsAttention', () => {
  it('a quiet tenant has nothing', () => {
    expect(needsAttention(quietTenant('deoleo', 'Deoleo'))).toEqual([]);
  });

  it('aggregates every abnormal item of a busy tenant', () => {
    expect(needsAttention(busyTenant())).toEqual([
      '2 KYCs breaching the Gifsy SLA',
      '12 KYCs breaching the field SLA',
      '5 negative wallets',
      '3 redemptions failed in the window, 2 via API',
      'Via API: 1 voucher stuck in processing > 30 min',
      '3 payouts failed or returned in the window (still open: 4 credit payouts (₹8,000) awaiting re-bank or reversal)',
      '8 messages failed delivery',
      'Targets changed — recalculate November 2026',
    ]);
  });

  it('owner D1 (fix round 4 item 8): negative wallets say how many points they owe; without the figure the bullet is unchanged', () => {
    const t = quietTenant('bajaj', 'Bajaj');
    t.points = ok({ credited: 0, redeemed: 0, expired: 0, negativeWallets: 8, owedPoints: 3549 });
    expect(needsAttention(t)).toEqual(['8 negative wallets (3,549 pts owed)']);
    t.points = ok({ credited: 0, redeemed: 0, expired: 0, negativeWallets: 8 });
    expect(needsAttention(t)).toEqual(['8 negative wallets']);
  });

  it('reversal readiness (engine retired 2026-11-21): un-sequenced / BLOCKED wallets are bullets only when > 0', () => {
    const t = quietTenant('bajaj', 'Bajaj');
    t.points = ok({ credited: 0, redeemed: 0, expired: 0, negativeWallets: 0 });
    expect(needsAttention(t)).toEqual([]);
    t.points = ok({ credited: 0, redeemed: 0, expired: 0, negativeWallets: 0, walletsNotSequenced: 12, walletsBlocked: 1 });
    expect(needsAttention(t)).toEqual([
      '12 wallets with points history not yet prepared for reversals — Gifsy: run the wallet backfill (dry run, then APPLY) for this client — see BAJAJ-PROD-FOLLOWUPS-RUNBOOK §C',
      '1 wallet blocked by the wallet backfill — fix the history and re-run it',
    ]);
    t.points = ok({ credited: 0, redeemed: 0, expired: 0, negativeWallets: 0, walletsNotSequenced: 1 });
    expect(needsAttention(t)).toEqual([
      '1 wallet with points history not yet prepared for reversals — Gifsy: run the wallet backfill (dry run, then APPLY) for this client — see BAJAJ-PROD-FOLLOWUPS-RUNBOOK §C',
    ]);
  });

  it('redemption refunds (owner 2026-12-09) render beside the gross "redeemed" only when > 0', () => {
    const t = quietTenant('bajaj', 'Bajaj');
    t.points = ok({ credited: 0, redeemed: 463476, redemptionRefunds: 48201, expired: 0, negativeWallets: 0 });
    const html = buildDailyOpsDigest(input([t])).html;
    expect(html).toContain('refunded (failed / cancelled / returned redemptions)');
    expect(html).toContain('48,201');
    t.points = ok({ credited: 0, redeemed: 0, redemptionRefunds: 10, expired: 0, negativeWallets: 0 });
    expect(buildDailyOpsDigest(input([t])).html).toContain('data-section="Points"'); // a refund-only day is not "quiet"
    t.points = ok({ credited: 0, redeemed: 5, expired: 0, negativeWallets: 0 });
    expect(buildDailyOpsDigest(input([t])).html).not.toContain('refunded (failed / cancelled / returned redemptions)');
  });

  it('reversal readiness renders the Points section even when nothing else moved (never an empty-looking tenant)', () => {
    const t = quietTenant('bajaj', 'Bajaj');
    t.points = ok({ credited: 0, redeemed: 0, expired: 0, negativeWallets: 0, walletsNotSequenced: 3, walletsBlocked: 2 });
    const r = buildDailyOpsDigest(input([t]));
    expect(r.html).toContain('data-section="Points"');
    expect(r.html).toContain('Not ready for reversals');
    expect(r.html).toContain('backfill not run');
    expect(r.attentionItems).toBe(5);
    // a quiet tenant without the figures stays quiet
    expect(buildDailyOpsDigest(input([quietTenant('deoleo', 'Deoleo')])).html).not.toContain('Not ready for reversals');
  });

  it('Hubble failures are NOT listed twice: they ride the redemption bullet; alone only if Redemptions failed to load', () => {
    const t = quietTenant('x', 'X');
    t.redemptions = ok({ requested: 2, completed: 0, failed: 2, failedNotRefunded: 0, failedRows: [] });
    t.vouchers = ok({ issued: 0, failed: 2, stuckProcessing: 0, needsReconcile: 0 });
    expect(needsAttention(t)).toEqual(['2 redemptions failed in the window, 2 via API']);
    t.redemptions = { ok: false, error: 'boom' };
    expect(needsAttention(t)).toEqual(["Couldn't load the Redemptions section", 'Via API: 2 vouchers failed']);
  });

  it('D4: a window figure and its still-open figure are ONE bullet; events = the larger of the two (no double count)', () => {
    const t = quietTenant('x', 'X');
    t.redemptions = ok({ requested: 1, completed: 0, failed: 1, failedNotRefunded: 1, failedRows: [] });
    if (t.payouts.ok) Object.assign(t.payouts.data, { failedOrReturned: 1, openFailedCredit: 1, openFailedCreditPaise: 50000n });
    t.salesImport = ok({ processed: 0, failed: 2, failedOpen: 1, openMonths: [] });
    expect(attentionItems(t)).toEqual([
      { text: '1 redemption failed in the window (1 still holding points, not refunded)', events: 1 },
      { text: '1 payout failed or returned in the window (still open: 1 credit payout (₹500) awaiting re-bank or reversal)', events: 1 },
      { text: 'Sales Import: 2 imports failed in the window (1 still not replaced by a successful upload)', events: 2 },
    ]);
    const r = buildDailyOpsDigest(input([t]));
    expect(r.attentionItems).toBe(4);
    expect(r.subject).toContain('— 4 items need attention (1 tenant)');
  });

  it('D4: attention counts EVENTS (12 breaching KYCs = 12), not bullets', () => {
    const t = quietTenant('x', 'X');
    if (t.kyc.ok) t.kyc.data.field = { pending: 12, within: 0, nearing: 0, breached: 12 };
    expect(buildDailyOpsDigest(input([t])).attentionItems).toBe(12);
  });

  it('standing "still open" items count even with no window activity', () => {
    const t = quietTenant('x', 'X');
    t.redemptions = ok({ requested: 0, completed: 0, failed: 0, failedNotRefunded: 1, failedRows: [] });
    if (t.payouts.ok) t.payouts.data.openFailedRedemption = 2;
    t.salesImport = ok({ processed: 0, failed: 0, failedOpen: 1, openMonths: [] });
    expect(needsAttention(t)).toEqual([
      "Still open: 1 failed redemption still holds the outlet's points (not refunded)",
      'Still open: 2 redemption payouts failed without a refund',
      'Still open: 1 failed Sales Import not yet replaced by a successful upload',
    ]);
  });

  it('a failed section is itself an attention item', () => {
    const t = quietTenant('deoleo', 'Deoleo');
    t.points = { ok: false, error: 'timeout' };
    expect(needsAttention(t)).toEqual(["Couldn't load the Points section"]);
  });

  it('sales-import failures and Hubble reconcile flags count', () => {
    const t = quietTenant('x', 'X');
    t.vouchers = ok({ issued: 0, failed: 0, stuckProcessing: 0, needsReconcile: 2 });
    t.salesImport = ok({ processed: 0, failed: 1, failedOpen: 0, openMonths: [] });
    expect(needsAttention(t)).toEqual(['Via API: 2 orders need reconcile', 'Sales Import: 1 import failed in the window']);
  });

  it('voucher code messages that could not be sent are an attention item (no silent pass-through)', () => {
    const t = quietTenant('x', 'X');
    t.vouchers = ok({ issued: 0, failed: 0, stuckProcessing: 0, needsReconcile: 0, voucherNotifyFailed: 2, voucherNotifyFailedOrders: ['BAJAJ-26-000050', 'BAJAJ-26-000051'] });
    expect(needsAttention(t)).toEqual(['Vouchers: 2 code messages to members not sent']);
  });

  it('a fast-tracked KYC at a field stage and a failed Billing progress section are attention items', () => {
    const t = quietTenant('x', 'X');
    if (t.kyc.ok) t.kyc.data.fieldFastTrackedExcluded = 1;
    t.billing = { ok: false, error: 'timeout' };
    expect(needsAttention(t)).toEqual([
      '1 fast-tracked KYC at a field stage — not on the field SLA, check by hand',
      "Couldn't load the Billing progress section",
    ]);
  });
});

describe('gifsyWideAttention (voucher dispersal)', () => {
  it('nothing when absent or clean', () => {
    expect(gifsyWideAttention({})).toEqual([]);
    expect(
      gifsyWideAttention({
        voucherDispersal: ok({ bought: 9, buyFailed: 0, messageFailed: 0, pending: 3, pendingRetryable: 0, buyFailedOpen: 0, messageFailedOpen: 0 }),
      }),
    ).toEqual([]);
  });

  it('failed purchases, failed WhatsApps and pending > 2 h are called out', () => {
    expect(gifsyWideAttention({ voucherDispersal: busyDispersal() })).toEqual([
      'Voucher dispersal: 2 purchases failed in the window (3 still open)',
      'Voucher dispersal: 4 WhatsApp messages failed in the window (4 still open)',
      'Voucher dispersal: 1 purchase unconfirmed via API for over 2 h (Retry available)',
    ]);
  });

  it('standing dispersal failures count even with nothing new in the window', () => {
    const d = ok({ bought: 0, buyFailed: 0, messageFailed: 0, pending: 0, pendingRetryable: 0, buyFailedOpen: 2, messageFailedOpen: 0 });
    expect(gifsyWideItems({ voucherDispersal: d })).toEqual([
      { text: 'Still open: Voucher dispersal: 2 purchases still failed (not retried)', events: 2 },
    ]);
  });

  it('Gifsy-wide OTP failures: pre-login + Gifsy staff, or the load failure; run notices first', () => {
    expect(gifsyWideAttention({ gifsyOtpFailed: ok({ preLogin: 4, gifsyStaff: 1 }) })).toEqual([
      '4 OTPs failed delivery before login (no tenant known)',
      '1 OTP to Gifsy staff failed delivery',
    ]);
    expect(gifsyWideAttention({ gifsyOtpFailed: { ok: false, error: 'x' }, runNotices: ['N1'] })).toEqual([
      'N1',
      "Couldn't load the Gifsy-wide OTP failures (x)",
    ]);
  });

  it('over-budget campaigns, failing status updates and late completions are each a line (never silent)', () => {
    const d = ok({
      bought: 0, buyFailed: 0, messageFailed: 0, pending: 0, pendingRetryable: 0, buyFailedOpen: 0, messageFailedOpen: 0,
      overBudgetCampaigns: 1, settleErrorCampaigns: 2, lateCompleted: 3,
    });
    expect(gifsyWideAttention({ voucherDispersal: d })).toEqual([
      "Voucher dispersal: 1 campaign over budget — spending is over the budget; see the campaign's budget breakdown",
      'Voucher dispersal: 2 campaigns whose status update keeps failing (contact Gifsy tech)',
      'Voucher dispersal: 3 purchases bought later via API after they had failed / been refused (in the window)',
    ]);
    const html = buildDailyOpsDigest(input([quietTenant('d', 'D')], { voucherDispersal: d })).html;
    expect(html).toContain('data-section="Voucher dispersal (Gifsy-wide)"');
    expect(html).toContain('over budget');
  });

  it('Hubble activity on earlier (retired) orders in the window is a line — not counted as spend', () => {
    const d = ok({
      bought: 0, buyFailed: 0, messageFailed: 0, pending: 0, pendingRetryable: 0, buyFailedOpen: 0, messageFailedOpen: 0, earlierOrderAlerts: 2,
    });
    expect(gifsyWideAttention({ voucherDispersal: d })).toEqual([
      'Voucher dispersal: The API provider reported activity on 2 earlier orders after a retry or a "not bought" mark (in the window) — check with the API provider (a voucher may have been issued twice, or a paid voucher may not have reached the person)',
    ]);
  });

  it('unrecognised Hubble statuses are their own line; the earlier-order figure sits in the window line; closed rows are informational', () => {
    const d = ok({
      bought: 0, buyFailed: 0, messageFailed: 0, pending: 1, pendingRetryable: 0, buyFailedOpen: 0, messageFailedOpen: 0,
      unrecognisedStatus: 1, earlierOrderAlerts: 1, markedClosed: 2,
    });
    expect(gifsyWideAttention({ voucherDispersal: d })).toEqual([
      'Voucher dispersal: The API provider reported activity on 1 earlier order after a retry or a "not bought" mark (in the window) — check with the API provider (a voucher may have been issued twice, or a paid voucher may not have reached the person)',
      'Voucher dispersal: 1 purchase with an API status we do not recognise — needs Gifsy tech',
    ]);
    const html = buildDailyOpsDigest(input([quietTenant('d', 'D')], { voucherDispersal: d })).html;
    const inWindow = html.slice(html.indexOf('In window'), html.indexOf('Right now'));
    expect(inWindow).toContain('earlier order reported via API');
    expect(html.slice(html.indexOf('Right now'))).toContain('closed (marked not bought)');
    expect(html.slice(html.indexOf('Right now'))).toContain('API status not recognised');
  });

  it('earlier-order alerts are worded per kind / status; resolved ones are listed apart (not an attention item)', () => {
    const d = ok({
      bought: 0, buyFailed: 0, messageFailed: 0, pending: 0, pendingRetryable: 0, buyFailedOpen: 0, messageFailedOpen: 0,
      earlierOrderAlerts: 5, earlierOrderAlertsBy: { superseded: 2, marked: 1, notApplied: 1, couldNotCheck: 1, noOrderUnverified: 0 }, earlierOrderAlertsResolved: 3,
    });
    expect(gifsyWideAttention({ voucherDispersal: d })).toEqual([
      'Voucher dispersal: The API provider reported activity on 2 earlier orders retired by a retry (in the window) — check with the API provider (a voucher may have been issued twice)',
      'Voucher dispersal: The API provider reported activity on the order of 1 row marked "not bought" (in the window) — check with the API provider (a voucher may have been issued; the row stays closed)',
      'Voucher dispersal: 1 order the API provider completed could not be applied to its row (in the window) — check with the API provider (a paid voucher may not have reached the person)',
      "Voucher dispersal: couldn't check 1 earlier order with the API provider — the lookup failed and no status is known yet (in the window); check it with the API provider",
    ]);
    const html = buildDailyOpsDigest(input([quietTenant('d', 'D')], { voucherDispersal: d })).html;
    const inWindow = html.slice(html.indexOf('In window'), html.indexOf('Right now'));
    expect(inWindow).toContain('earlier-order alert resolved (Via API: failed / no order)');
  });

  it('an alert still OPEN from earlier days stays an attention item every day ("still open", by kind) until resolved', () => {
    const d = ok({
      bought: 0, buyFailed: 0, messageFailed: 0, pending: 0, pendingRetryable: 0, buyFailedOpen: 0, messageFailedOpen: 0,
      earlierOrderAlerts: 0, earlierOrderAlertsBy: { superseded: 0, marked: 0, notApplied: 0, couldNotCheck: 0, noOrderUnverified: 0 },
      earlierOrderAlertsOpen: 5, earlierOrderAlertsOpenBy: { superseded: 1, marked: 1, notApplied: 1, couldNotCheck: 1, noOrderUnverified: 1 },
    });
    expect(gifsyWideAttention({ voucherDispersal: d })).toEqual([
      "Voucher dispersal: still open: 5 order alerts (1 earlier order, 1 marked row, 1 order not applied, 1 couldn't check, 1 no order (unverified)) — open until the API provider confirms the order failed / there is no order; see the campaign pages",
    ]);
    const html = buildDailyOpsDigest(input([quietTenant('d', 'D')], { voucherDispersal: d })).html;
    expect(html.slice(html.indexOf('Right now'))).toContain('order alerts still open');
  });

  it('only resolved alerts → the section still shows (not empty), no attention item', () => {
    const d = ok({
      bought: 0, buyFailed: 0, messageFailed: 0, pending: 0, pendingRetryable: 0, buyFailedOpen: 0, messageFailedOpen: 0,
      earlierOrderAlerts: 0, earlierOrderAlertsBy: { superseded: 0, marked: 0, notApplied: 0, couldNotCheck: 0, noOrderUnverified: 0 }, earlierOrderAlertsResolved: 1,
    });
    expect(gifsyWideAttention({ voucherDispersal: d })).toEqual([]);
    expect(buildDailyOpsDigest(input([quietTenant('d', 'D')], { voucherDispersal: d })).html).toContain('data-section="Voucher dispersal (Gifsy-wide)"');
  });

  it('a load failure is itself an item', () => {
    expect(gifsyWideAttention({ voucherDispersal: { ok: false, error: 'boom' } })).toEqual([
      "Couldn't load the Voucher dispersal section",
    ]);
  });
});

describe('buildDailyOpsDigest', () => {
  it('subject: [Gifsy] prefix, the date and EVERY attention item (tenants + Gifsy-wide)', () => {
    const r = buildDailyOpsDigest(input([busyTenant(), quietTenant('deoleo', 'Deoleo')]));
    // events: 2 + 12 + 5 + 3 + 1 + max(3, 4) + 8 + 1
    expect(r.subject).toBe('[Gifsy] Daily operations — 13 Nov 2026 — 36 items need attention (1 tenant)');
    expect(r.key).toBe('dailyDigest');
    expect(r.tenantsNeedingAttention).toBe(1);
    expect(r.attentionItems).toBe(36);
  });

  it('all quiet → still a full email that says so', () => {
    const r = buildDailyOpsDigest(input([quietTenant('deoleo', 'Deoleo')]));
    expect(r.subject).toBe('[Gifsy] Daily operations — 13 Nov 2026 — all quiet');
    expect(r.html).toContain('All quiet — nothing needs attention.');
    expect(r.html).toContain('All quiet — nothing to report.');
  });

  it('subject never says "all quiet"/0 while a red OTP problem is in the body', () => {
    const r = buildDailyOpsDigest(input([quietTenant('d', 'D')], { gifsyOtpFailed: ok({ preLogin: 2, gifsyStaff: 0 }) }));
    expect(r.subject).toBe('[Gifsy] Daily operations — 13 Nov 2026 — 2 items need attention (Gifsy-wide)');
    expect(r.attentionItems).toBe(2);
    const failed = buildDailyOpsDigest(input([quietTenant('d', 'D')], { gifsyOtpFailed: { ok: false, error: 'boom' } }));
    expect(failed.subject).toBe('[Gifsy] Daily operations — 13 Nov 2026 — INCOMPLETE — 1 item needs attention (Gifsy-wide)');
    expect(failed.html).not.toContain('All quiet — nothing needs attention.');
  });

  it('run notices: red "incomplete" box at the top, attention items, INCOMPLETE in the subject', () => {
    const r = buildDailyOpsDigest(
      input([quietTenant('d', 'D')], {
        runNotices: ["Couldn't load the tenant list (x)"],
        sharedFailures: [{ key: 'shared/tenants', label: 'tenant list' }],
      }),
    );
    expect(r.subject).toBe('[Gifsy] Daily operations — 13 Nov 2026 — INCOMPLETE — 1 item needs attention (Gifsy-wide)');
    expect(r.html).toContain('data-run-notices="1"');
    expect(r.html).toContain('This digest is incomplete');
    expect(r.html.indexOf('This digest is incomplete')).toBeLessThan(r.html.indexOf('All tenants'));
  });

  it('D2: any failed section makes the digest INCOMPLETE (subject + red box) and is listed by failedSections', () => {
    const t = quietTenant('bajaj', 'Bajaj');
    t.points = { ok: false, error: 'not loaded (time budget)' };
    const inp = input([t], { voucherDispersal: { ok: false, error: 'x' } });
    expect(failedSections(inp)).toEqual([
      { key: 'bajaj/points', label: 'Bajaj: Points' },
      { key: 'gifsy/voucher-dispersal', label: 'Voucher dispersal' },
    ]);
    const r = buildDailyOpsDigest(inp);
    expect(r.subject).toContain('INCOMPLETE — ');
    expect(r.html).toContain('Not loaded: Bajaj: Points; Voucher dispersal — those figures are missing below and will be repeated in the next digest.');
    expect(r.failedSections).toHaveLength(2);
  });

  it('D2t: a failed TDS (194R) section also makes the run DEGRADED (listed by failedSections)', () => {
    const t = quietTenant('bajaj', 'Bajaj');
    t.tds = { ok: false, error: 'report failed' };
    expect(failedSections(input([t]))).toEqual([{ key: 'bajaj/tds', label: 'Bajaj: TDS (194R)' }]);
  });

  it('D2c: a section failing 3 runs in a row → "INCOMPLETE 3 days" in the subject and a red line', () => {
    const t = quietTenant('bajaj', 'Bajaj');
    t.points = { ok: false, error: 'x' };
    const r = buildDailyOpsDigest(input([t], { incompleteStreak: { runs: 3, sections: ['Bajaj: Points'] } }));
    expect(r.subject).toBe('[Gifsy] Daily operations — 13 Nov 2026 — INCOMPLETE 3 days — 1 item needs attention (1 tenant)');
    expect(r.html).toContain('Bajaj: Points failed to load 3 runs in a row.');
    const two = buildDailyOpsDigest(input([t], { incompleteStreak: { runs: 2, sections: ['Bajaj: Points'] } }));
    expect(two.subject).toContain('— INCOMPLETE — ');
  });

  it('D2a: the repeat notice is shown plainly at the top (not an attention item)', () => {
    const r = buildDailyOpsDigest(
      input([quietTenant('d', 'D')], {
        repeatNotice: "This email repeats X because the 12 Nov 2026 digest was incomplete (Bajaj: Points). Don't add these figures to that day's.",
      }),
    );
    expect(r.html).toContain('data-repeat-notice="1"');
    expect(r.html.indexOf('data-repeat-notice')).toBeLessThan(r.html.indexOf('All tenants'));
    expect(r.attentionItems).toBe(0);
  });

  it('non-ACTIVE tenants: shown (marked) with activity / open items, otherwise NAMED as not shown', () => {
    const busyOnboarding = { ...quietTenant('o', 'Onb Co'), status: 'ONBOARDING' as const };
    busyOnboarding.points = ok({ credited: 10, redeemed: 0, expired: 0, negativeWallets: 0 });
    const quietInactive = { ...quietTenant('i', 'Old Co'), status: 'INACTIVE' as const };
    // Billing progress alone (always rendered for Sales-Import tenants) is not "activity".
    quietInactive.billing = ok({ month: '2026-11', kpiLabel: null, asOf: null, withTarget: 0, notStarted: 0, noTarget: 0, notCovered: 0, targetsOutsideRoster: 0 });
    const r = buildDailyOpsDigest(input([quietTenant('a', 'Active Co'), busyOnboarding, quietInactive]));
    expect(r.html).toContain('data-tenant="o"');
    expect(r.html).toContain('>ONBOARDING<');
    expect(r.html).toContain('Onb Co (ONBOARDING)');
    expect(r.html).not.toContain('data-tenant="i"');
    expect(r.html).toContain('Not shown (not ACTIVE, no activity and no open items): Old Co (INACTIVE).');
    expect(r.hiddenTenants).toBe(1);
    expect(r.html).toContain('data-tenant="a"'); // ACTIVE tenants always shown
  });

  it('dropped (non-internal) recipients are named in the footer', () => {
    const r = buildDailyOpsDigest(input([quietTenant('d', 'D')], { droppedRecipients: ['cfo@acme.com'] }));
    expect(r.html).toContain('Not sent to cfo@acme.com — not an internal address');
  });

  it('window notes ride the intro line', () => {
    const r = buildDailyOpsDigest(input([quietTenant('d', 'D')], { windowNotes: ['(manual re-run)'] }));
    expect(r.html).toContain('Window: Thu 12 Nov, 09:30 → Fri 13 Nov, 09:30 IST — (manual re-run)');
  });

  it('vouchers show live problems for a tenant with the API provider switched off, labelled so', () => {
    const t = { ...quietTenant('x', 'X'), hubbleEnabled: false };
    t.vouchers = ok({ issued: 0, failed: 0, stuckProcessing: 1, needsReconcile: 0 });
    const html = buildDailyOpsDigest(input([t])).html;
    expect(html).toContain('data-section="Vouchers (Via API) — integration switched off"');
    expect(needsAttention(t)).toEqual(['Via API: 1 voucher stuck in processing > 30 min']);
  });

  it('payouts: the batches line shows outlets (old Credits email figure) and a still-open line', () => {
    const html = buildDailyOpsDigest(input([busyTenant()])).html;
    expect(html).toContain('outlets <strong style="color:#111827;">412</strong>');
    expect(html).toContain('credit failed (re-bank / reverse)');
  });

  it('TDS (194R): retailers with TDS taken in excess are listed (count + amount + names) and flagged in Needs attention', () => {
    const t = {
      ...quietTenant('bajaj', 'Bajaj'),
      tds: ok({
        fyLabel: '2026-27',
        excessRetailerCount: 2,
        totalExcessPaise: 450000n,
        sample: [
          { retailer: 'ABCDE1234F', excessPaise: 300000n },
          { retailer: 'NO PAN — Shop B', excessPaise: 150000n },
        ],
      }),
    };
    const html = buildDailyOpsDigest(input([t])).html;
    expect(html).toContain('data-section="TDS (194R)"');
    expect(html).toContain('ABCDE1234F');
    expect(html).toContain('₹4,500');
    expect(needsAttention(t)).toContain('TDS taken in excess for 2 retailers (₹4,500) — flagged, no automatic refund');
  });

  it('TDS (194R): nothing in excess → no section, no attention item', () => {
    const t = { ...quietTenant('bajaj', 'Bajaj'), tds: ok({ fyLabel: '2026-27', excessRetailerCount: 0, totalExcessPaise: 0n, sample: [] }) };
    const html = buildDailyOpsDigest(input([t])).html;
    expect(html).not.toContain('data-section="TDS (194R)"');
    expect(needsAttention(t)).toEqual([]);
  });

  it('payouts: payouts settled by TDS withholding are a SEPARATE figure, never "paid" money (A-M3/B-M1)', () => {
    const html = buildDailyOpsDigest(input([busyTenant()])).html;
    expect(html).toContain('settled by TDS withholding');
    expect(html).toContain('3 (₹15,000)');
  });

  it('a quiet tenant renders as just its name + one line (every section hidden)', () => {
    const html = buildDailyOpsDigest(input([quietTenant('deoleo', 'Deoleo')])).html;
    const block = html.slice(html.indexOf('data-tenant="deoleo"'));
    expect(block).not.toContain('data-section=');
    expect(block).not.toContain('Needs attention');
    expect(block).toContain('All quiet — nothing to report.');
  });

  it('hides an empty section but shows a non-empty one', () => {
    const t = quietTenant('deoleo', 'Deoleo');
    t.points = ok({ credited: 500, redeemed: 0, expired: 0, negativeWallets: 0 });
    const html = buildDailyOpsDigest(input([t])).html;
    expect(html).toContain('data-section="Points"');
    expect(html).not.toContain('data-section="Redemptions"');
    expect(html).not.toContain('All quiet — nothing to report.');
  });

  it('orders tenants by needs-attention desc, then name', () => {
    const a = quietTenant('a', 'Alpha');
    const z = quietTenant('z', 'Zulu');
    z.redemptions = ok({ requested: 1, completed: 0, failed: 1, failedNotRefunded: 0, failedRows: [] });
    const m = quietTenant('m', 'Mike');
    const html = buildDailyOpsDigest(input([a, m, z])).html;
    const pos = (id: string) => html.indexOf(`data-tenant="${id}"`);
    expect(pos('z')).toBeLessThan(pos('a'));
    expect(pos('a')).toBeLessThan(pos('m'));
    // The summary table follows the same order.
    expect(html.indexOf('>Zulu<')).toBeLessThan(html.indexOf('>Alpha<'));
  });

  it('escapes every dynamic value', () => {
    const t = busyTenant();
    t.name = '<script>alert(1)</script>';
    const r = buildDailyOpsDigest(input([t]));
    expect(r.html).not.toContain('<script>');
    expect(r.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(r.html).toContain('Patel &amp; Sons &lt;Wholesale&gt;');
  });

  it('a failed section renders "couldn\'t load this section" (escaped reason) and the rest still renders', () => {
    const t = busyTenant();
    t.messages = { ok: false, error: 'relation "x" <does not exist>' };
    const html = buildDailyOpsDigest(input([t])).html;
    expect(html).toContain("Couldn't load this section (relation &quot;x&quot; &lt;does not exist&gt;).");
    expect(html).toContain("Couldn&#39;t load the Messages section");
    expect(html).toContain('data-section="KYC"');
    expect(html).toContain('data-section="Payouts"');
  });

  it('Visibility (PHOTO_APPROVAL): reviews done (one per capture per day) + the open queues, in plain words', () => {
    const t = busyTenant();
    t.visibility = ok({
      submitted: 12, approved: 7, rejected: 3, pending: 12, month: '2026-11', reviewActions: 10,
      waiting: 6, waitingAllMonths: 9, waitingEarlierMonths: 3, needsRetake: 2, waitingOnReps: 3, closedNotApproved: 4,
    });
    const html = buildDailyOpsDigest(input([t])).html;
    expect(html).toContain('reviews done (one per capture per day, its final outcome)');
    expect(html).toContain('sent back / rejected');
    expect(html).toContain('waiting for review');
    // The whole queue, with the earlier-months share called out.
    expect(html).toContain('9 (3 from earlier months)');
    expect(html).toContain('waiting on reps');
    expect(html).toContain('not approved — window closed (November 2026)');
    expect(html).not.toContain('pending review');
    expect(html).not.toContain('needs re-take (waiting on reps)');
  });

  it('Visibility never disappears while anything is waiting — even a quiet window with only older captures waiting', () => {
    const t = quietTenant('bajaj', 'Bajaj');
    t.visibility = ok({
      submitted: 0, approved: 0, rejected: 0, pending: 2, month: '2026-11', reviewActions: 0,
      waiting: 0, waitingAllMonths: 2, waitingEarlierMonths: 2, needsRetake: 0, waitingOnReps: 0, closedNotApproved: 0,
    });
    const html = buildDailyOpsDigest(input([t])).html;
    expect(html).toContain('data-section="Visibility"');
    expect(html).toContain('2 (2 from earlier months)');
  });

  it('hides empty Hubble / Visibility / Sales Import, shows them when present', () => {
    const quiet = buildDailyOpsDigest(input([quietTenant('deoleo', 'Deoleo')])).html;
    expect(quiet).not.toContain('Vouchers (Via API)');
    expect(quiet).not.toContain('data-section="Visibility"');
    expect(quiet).not.toContain('data-section="Sales Import"');
    const busy = buildDailyOpsDigest(input([busyTenant()])).html;
    expect(busy).toContain('Vouchers (Via API)');
    expect(busy).toContain('data-section="Visibility"');
    expect(busy).toContain('data-section="Sales Import"');
    expect(busy).toContain('Yes — recalculate');
  });

  describe('Location line (LOCATION-GATE.md)', () => {
    const loc = (o: Partial<{ requireLocation: boolean; kycs: number; captures: number; noGps: number; poorAccuracy: number; blockedOutside: number }> = {}) =>
      ok({ requireLocation: false, kycs: 0, captures: 0, noGps: 0, poorAccuracy: 0, blockedOutside: 0, ...o });

    it('hidden for an emergency-off tenant with no activity in the window', () => {
      const t = quietTenant('deoleo', 'Deoleo');
      t.location = loc();
      expect(buildDailyOpsDigest(input([t])).html).not.toContain('data-section="Location"');
    });

    it('AUDIT 2026-11-21 #4: emergency off WITH activity → shown (history never hidden) with the loud "switched OFF" note', () => {
      const t = quietTenant('deoleo', 'Deoleo');
      t.location = loc({ kycs: 12, captures: 3, noGps: 2, poorAccuracy: 4 });
      const html = buildDailyOpsDigest(input([t])).html;
      expect(html).toContain('data-section="Location"');
      expect(html).toContain('is currently switched OFF for this client (emergency off)');
      expect(html).toMatch(/without GPS <strong style="color:#b45309;">2<\/strong>/);
      expect(html).not.toContain('&quot;Require location&quot; is ON');
    });

    it('setting ON with captures → no GPS / poor accuracy counts in amber', () => {
      const t = quietTenant('bajaj', 'Bajaj');
      t.location = loc({ requireLocation: true, kycs: 12, captures: 3, noGps: 2, poorAccuracy: 4 });
      const html = buildDailyOpsDigest(input([t])).html;
      expect(html).toContain('data-section="Location"');
      expect(html).toMatch(/without GPS <strong style="color:#b45309;">2<\/strong>/);
      expect(html).toMatch(/accuracy worse than 50 m <strong style="color:#b45309;">4<\/strong>/);
    });

    it('shown for a tenant with the setting ON even with zero captures, incl. the blocked count', () => {
      const t = quietTenant('bajaj', 'Bajaj');
      t.location = loc({ requireLocation: true, blockedOutside: 3 });
      const html = buildDailyOpsDigest(input([t])).html;
      expect(html).toContain('data-section="Location"');
      expect(html).toContain('&quot;Require location&quot; is ON');
      expect(html).toContain('blocked outside the 200 m fence');
    });

    it('a failed Location load degrades the run like any section', () => {
      const t = quietTenant('bajaj', 'Bajaj');
      t.location = { ok: false, error: 'boom' };
      expect(failedSections(input([t]))).toContainEqual({ key: 'bajaj/location', label: 'Bajaj: Location' });
    });
  });

  it('lists failed redemptions and caps the rows at 10', () => {
    const t = quietTenant('x', 'X');
    const rows = Array.from({ length: 14 }, (_, i) => ({ outlet: `Outlet ${i}`, reward: 'R', reason: 'why' }));
    t.redemptions = ok({ requested: 14, completed: 0, failed: 14, failedNotRefunded: 0, failedRows: rows });
    const html = buildDailyOpsDigest(input([t])).html;
    expect(html).toContain('Outlet 9<');
    expect(html).not.toContain('Outlet 10<');
    expect(html).toContain('Showing the latest 10 of 14.');
  });

  it('surfaces Gifsy-wide OTP failures (or their load failure) in the Gifsy-wide box', () => {
    const r1 = buildDailyOpsDigest(input([quietTenant('d', 'D')], { gifsyOtpFailed: ok({ preLogin: 4, gifsyStaff: 2 }) }));
    expect(r1.html).toContain('4 OTPs failed delivery before login');
    expect(r1.html).toContain('2 OTPs to Gifsy staff failed delivery');
    expect(r1.html).toContain('Needs attention — Gifsy-wide');
    expect(r1.html).not.toContain('All quiet — nothing needs attention.');
    const r2 = buildDailyOpsDigest(input([quietTenant('d', 'D')], { gifsyOtpFailed: { ok: false, error: 'boom' } }));
    expect(r2.html).toContain('Couldn&#39;t load the Gifsy-wide OTP failures (boom)');
  });

  it('voucher dispersal: hidden when all zero; shown + Gifsy-wide box + subject suffix when there are problems', () => {
    const zero = buildDailyOpsDigest(input([quietTenant('d', 'D')], { voucherDispersal: zeroDispersal() }));
    expect(zero.html).not.toContain('Voucher dispersal');
    expect(zero.subject).toBe('[Gifsy] Daily operations — 13 Nov 2026 — all quiet');
    expect(zero.html).toContain('All quiet — nothing needs attention.');

    const busy = buildDailyOpsDigest(input([quietTenant('d', 'D')], { voucherDispersal: busyDispersal() }));
    // events: max(2, 3) + max(4, 4) + 1
    expect(busy.subject).toBe('[Gifsy] Daily operations — 13 Nov 2026 — 8 items need attention (Gifsy-wide)');
    expect(busy.gifsyWideItems).toBe(3);
    expect(busy.attentionItems).toBe(8);
    expect(busy.html).toContain('Needs attention — Gifsy-wide');
    expect(busy.html).toContain('data-section="Voucher dispersal (Gifsy-wide)"');
    expect(busy.html).not.toContain('All quiet — nothing needs attention.');

    const failed = buildDailyOpsDigest(input([quietTenant('d', 'D')], { voucherDispersal: { ok: false, error: 'no table' } }));
    expect(failed.html).toContain("Couldn't load this section (no table).");
    expect(failed.html).not.toContain('All quiet — nothing needs attention.');
  });

  it('live hierarchy (2026-12-22): KYCs with no active manager above the rep → an attention item + a red note in the KYC section', () => {
    const t = quietTenant('x', 'X');
    if (t.kyc.ok) t.kyc.data.fieldNoActiveApprover = 2;
    expect(needsAttention(t)).toContain("2 KYCs waiting: No active manager above this rep. Fix it in Hierarchy: add a phone/name to their manager's position, or change who the rep reports to.");
    const html = buildDailyOpsDigest(input([t])).html;
    expect(html).toContain('2 KYCs waiting: No active manager above this rep. Fix it in Hierarchy: add a phone/name to their manager');
  });

  it('KYC: fast-tracked count rides the Gifsy line; a field-stage fast-track gets a red note', () => {
    const html = buildDailyOpsDigest(input([busyTenant()])).html;
    expect(html).toContain('of which fast-tracked (skipped field)');
    const t = quietTenant('x', 'X');
    if (t.kyc.ok) t.kyc.data.fieldFastTrackedExcluded = 2;
    const h2 = buildDailyOpsDigest(input([t])).html;
    expect(h2).toContain('2 fast-tracked KYCs are at a field stage — left out of the field SLA');
  });

  it('billing progress: "N of M", data date, not-counted notes, and the honest empty / no-KPI states', () => {
    const busy = buildDailyOpsDigest(input([busyTenant()])).html;
    expect(busy).toContain('data-section="Billing progress"');
    expect(busy).toContain('1,840 of 6,417 with a target');
    expect(busy).toContain('KPI Total Sales · data up to 12 Nov 2026');
    expect(busy).toContain('Not counted above: 35 outlets have no target; 2 targets are for outlets not in the live roster.');
    // Owner 2026-12-09: approved-KYC outlets only, said in one line with the left-out count.
    expect(busy).toContain('Approved-KYC outlets only · 1,290 outlets with KYC not yet approved are not counted');

    const base = { month: '2026-11', asOf: null, withTarget: 0, notStarted: 0, noTarget: 0, notCovered: 0, targetsOutsideRoster: 0 };
    const t1 = quietTenant('a', 'A');
    t1.billing = ok({ ...base, kpiLabel: null });
    expect(buildDailyOpsDigest(input([t1])).html).toContain("No enabled KPI for this tenant — billing progress for November 2026 can&#39;t be shown.");
    const t2 = quietTenant('b', 'B');
    t2.billing = ok({ ...base, kpiLabel: 'Total Sales' });
    const h2 = buildDailyOpsDigest(input([t2])).html;
    expect(h2).toContain('No outlet has a Total Sales target for November 2026 — nothing to measure.');
    expect(h2).toContain('no sales uploaded for November 2026 yet');
    // Approved scope (owner 2026-12-09): the empty state names approved-KYC outlets; the scope line has the count.
    const t3 = quietTenant('c', 'C');
    t3.billing = ok({ ...base, kpiLabel: 'Total Sales', kycNotApproved: 1 });
    const h3 = buildDailyOpsDigest(input([t3])).html;
    expect(h3).toContain('No approved-KYC outlet has a Total Sales target for November 2026 — nothing to measure.');
    expect(h3).toContain('Approved-KYC outlets only · 1 outlet with KYC not yet approved is not counted');
  });

  /**
   * The committed owner-facing sample (platform/docs/plans/samples/daily-ops-digest-sample.html) is a
   * golden file of this fixture. Regenerate after an intentional layout change with:
   *   UPDATE_DIGEST_SAMPLE=1 npx jest src/reports/scheduled/daily-ops-digest-report.spec.ts
   */
  it('matches the committed sample HTML (busy Bajaj-like + quiet Deoleo-like tenant)', () => {
    const quietDeoleo = quietTenant('deoleo', 'Deoleo India');
    const html = buildDailyOpsDigest(
      input([quietDeoleo, busyTenant()], { gifsyOtpFailed: ok({ preLogin: 0, gifsyStaff: 0 }), voucherDispersal: busyDispersal() }),
    ).html;
    const file = path.resolve(__dirname, '../../../../platform/docs/plans/samples/daily-ops-digest-sample.html');
    if (process.env.UPDATE_DIGEST_SAMPLE === '1') {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, html, 'utf8');
    }
    expect(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).toBe(html.replace(/\r\n/g, '\n'));
  });
});

describe('Held opening balances (client migration) — digest line', () => {
  const held = (over: Partial<import('./report.types').HeldBalancesSection> = {}) => ({
    totalRows: 40,
    appliedInWindow: 2,
    appliedInWindowPoints: 3127,
    waiting: 38,
    waitingPoints: 119718,
    waitingNeedsApplyNow: 0,
    failed: 0,
    failedPoints: 0,
    ...over,
  });

  it('prints the owner line for a tenant with held rows; no section for tenants without (Deoleo)', () => {
    const t = { ...quietTenant('bajaj', 'Bajaj'), heldBalances: ok(held()) };
    const r = buildDailyOpsDigest(input([t, quietTenant('deoleo', 'Deoleo')]));
    expect(r.html).toContain('Held opening balances: 2 applied since the last report (3,127 pts), 38 still waiting (1,19,718 pts), 0 failed.');
    expect(r.html).not.toMatch(/applied today/);
    expect(r.html.match(/Held opening balances:/g)).toHaveLength(1);
    expect(attentionItems(t)).toEqual([]);
  });

  it('FAILED rows and rows waiting for an "Apply now" are attention items (never silent)', () => {
    const t = { ...quietTenant('bajaj', 'Bajaj'), heldBalances: ok(held({ failed: 3, failedPoints: 812, waitingNeedsApplyNow: 1 })) };
    expect(needsAttention(t)).toEqual([
      '3 held opening balances FAILED (812 pts) — not posted; see Gifsy → Held Balances',
      '1 held opening balance waits for a Gifsy "Apply now" (the outlet\'s wallet already has activity)',
    ]);
    const r = buildDailyOpsDigest(input([t]));
    expect(r.html).toContain('3 failed (812 pts).');
    expect(r.attentionItems).toBe(4);
  });

  it('splits the waiting rows by state and names the report window (no "today" claim)', () => {
    const t = {
      ...quietTenant('bajaj', 'Bajaj'),
      heldBalances: ok(held({
        windowLabel: 'Fri 20 Nov, 09:30 → Sat 21 Nov, 09:30 IST',
        waitingByState: { NOT_ON_PORTAL: 30, AWAITING_KYC: 6, WALLET_EMPTY: 1, NEEDS_APPLY_NOW: 1, AMBIGUOUS_OUTLET: 0 },
        waitingNeedsApplyNow: 1,
        retrying: 1,
      })),
    };
    const r = buildDailyOpsDigest(input([t]));
    expect(r.html).toContain(
      'applied since the last report (Fri 20 Nov, 09:30 – Sat 21 Nov, 09:30 IST) (3,127 pts), 38 still waiting (1,19,718 pts) [30 not on portal; 6 on portal awaiting first KYC; 1 wallet empty — applying; 1 wallet has activity — needs Apply now; 1 retrying after a temporary error], 0 failed.',
    );
  });

  it('a section that failed to load is reported (degraded run), never hidden', () => {
    const t = { ...quietTenant('bajaj', 'Bajaj'), heldBalances: { ok: false as const, error: 'db timeout' } };
    expect(failedSections(input([t]))).toEqual([{ key: 'bajaj/heldBalances', label: 'Bajaj: Held opening balances' }]);
    expect(needsAttention(t)).toEqual(["Couldn't load the Held opening balances section"]);
  });
});

describe('Daily Ops Digest — client fund line (fund reconciliation)', () => {
  const fund = (o: Record<string, unknown> = {}) => ({
    balancePaise: 50_000_00n,
    committedPaise: 12_000_00n,
    thresholdPaise: 1_00_000_00n,
    isLow: true,
    hasOpening: true,
    missingRates: 0,
    recipients: 2,
    ...o,
  });

  it('renders balance, committed and LOW + today\'s e-mail outcome; LOW is a needs-attention item', () => {
    const t = { ...quietTenant('bajaj', 'Bajaj'), fund: ok({ ...fund(), alert: { status: 'sent', recipients: 2 } }) };
    const html = buildDailyOpsDigest(input([t])).html;
    expect(html).toContain('Fund');
    expect(html).toContain('LOW — threshold');
    expect(html).toContain('Low-balance e-mail sent to 2 recipients.');
    expect(needsAttention(t)[0]).toMatch(/^Fund balance LOW: .*nothing is blocked$/);
  });

  it('a failed client e-mail and lines without a rate are called out loudly', () => {
    const t = { ...quietTenant('bajaj', 'Bajaj'), fund: ok({ ...fund({ isLow: true, missingRates: 3 }), alert: { status: 'failed', error: 'SMTP down' } }) };
    const items = needsAttention(t);
    expect(items).toContain('Fund low-balance e-mail to the client NOT sent: SMTP down');
    expect(items).toContain('Fund: 3 spend lines charged without a rate (voucher brand discount / agency fee not set)');
  });

  it('not low → a plain line, no attention; a failed fund section degrades the run', () => {
    const t = { ...quietTenant('bajaj', 'Bajaj'), fund: ok(fund({ isLow: false, balancePaise: 5_00_000_00n })) };
    expect(needsAttention(t)).toEqual([]);
    expect(buildDailyOpsDigest(input([t])).html).toContain('committed, not yet paid');
    const bad = { ...quietTenant('bajaj', 'Bajaj'), fund: { ok: false as const, error: 'db timeout' } };
    expect(failedSections(input([bad]))).toEqual([{ key: 'bajaj/fund', label: 'Bajaj: Fund' }]);
  });

  it('a client without a fund set-up gets no fund line', () => {
    expect(buildDailyOpsDigest(input([quietTenant('deoleo', 'Deoleo')])).html).not.toContain('committed, not yet paid');
  });
});

// OWNER RULE (2026-11-26): an e-mailed digest can be forwarded to a client — the digest AS SENT never names the
// voucher fulfiller: the section wording is neutral at source, and a stored failure reason (provider error text)
// is shown in neutral words. Links and every other value are untouched.
describe('digest — no fulfiller name', () => {
  it('a busy digest (vouchers, failed-redemption reasons, dispersal alerts) contains no "hubble" in subject or HTML', () => {
    const d = buildDailyOpsDigest(
      input([busyTenant()], {
        voucherDispersal: ok({
          bought: 180, buyFailed: 2, messageFailed: 4, pending: 12, pendingRetryable: 1, buyFailedOpen: 3, messageFailedOpen: 4,
          unrecognisedStatus: 1, lateCompleted: 2, earlierOrderAlerts: 2, earlierOrderAlertsResolved: 1,
        }),
      }),
    );
    expect(d.subject).not.toMatch(/hubble/i);
    expect(d.html).not.toMatch(/hubble/i);
    expect(d.html).toContain('Vouchers (Via API)');
    expect(d.html).toContain('Via API: insufficient balance');
  });
});

describe('notification outbox backlog (incident 2026-12-23)', () => {
  it('a stuck outbox (eligible rows queued > 60 min) is a Gifsy-wide attention item naming the tenants; 0 → hidden; a failed check is said', () => {
    const items = gifsyWideItems({
      notificationOutbox: { ok: true, data: { stale: 1286, oldestAt: '2026-12-23T10:23:29.000Z', clients: ['Bajaj Consumer Care'] } },
    });
    expect(items).toHaveLength(1);
    expect(items[0].events).toBe(1286);
    expect(items[0].text).toMatch(/^Outlet messages stuck: 1,286 WhatsApp\/SMS\/app notices ready to send but still waiting more than an hour after they were queued \(Bajaj Consumer Care\), oldest queued .* — check the push-drain scheduler/);
    expect(gifsyWideItems({ notificationOutbox: { ok: true, data: { stale: 0, oldestAt: null, clients: [] } } })).toEqual([]);
    expect(gifsyWideItems({ notificationOutbox: { ok: false, error: 'db down' } as never })[0].text).toBe("Couldn't load the outlet-message queue check (db down)");
  });
});
