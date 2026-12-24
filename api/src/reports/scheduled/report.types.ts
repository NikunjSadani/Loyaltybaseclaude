/**
 * Shared contract for the scheduled INTERNAL Gifsy email — the Daily Operations Digest
 * (owner-approved 2026-11-13, replaces the earlier separate "Credits/Payouts summary" and
 * "KYC actionables digest" emails). See platform/docs/plans/DAILY-OPS-DIGEST.md.
 *
 * Seam: the RUNNER (scheduled-reports.service.ts) does ALL the Prisma, per tenant, per section
 * (each section in its own try/catch), and hands the PURE builder (daily-ops-digest-report.ts)
 * these plain structs. The builder never touches the DB or the clock — every value it renders
 * comes from here, so its HTML is deterministic and unit-testable.
 */

/** Stable report key — also the key the recipient list is stored under (reportRecipients). */
export type ReportKey = 'dailyDigest';

/** The reporting window: [startMs, endMs) in UTC-ms — since the last SUCCESSFUL send (digest-run-state.ts). */
export interface DigestWindow {
  startMs: number;
  endMs: number;
  /** Human window label, e.g. "Sat 08 Nov, 09:30 → Mon 10 Nov, 09:30 IST". */
  label: string;
}

/** A section either loaded, or failed (rendered as "couldn't load this section" — never omitted). */
export type SectionResult<T> = { ok: true; data: T } | { ok: false; error: string };

/** One SLA stage bucket: pending rows, split by how they sit against the stage's business-hours target. */
export interface SlaBucket {
  pending: number;
  /** age < 75% of the target. */
  within: number;
  /** 75% of the target ≤ age ≤ target — about to breach. */
  nearing: number;
  /** age > target. */
  breached: number;
}

export interface KycSection {
  /** KycSubmission.submittedAt in the window. */
  submitted: number;
  /** status APPROVED with approvedAt in the window. */
  approved: number;
  /** KycStatusHistory → REJECTED / RE_UPLOAD_REQUIRED / RESUBMISSION_REQUIRED in the window. */
  rejected: number;
  /** Pending in the field chain (submitted → reaching Gifsy). */
  field: SlaBucket;
  /** Pending at Gifsy (PENDING_GIFSY). */
  gifsy: SlaBucket;
  /**
   * Of `gifsy.pending`: KYCs that went straight to Gifsy through the GIFSY-reject fast-track (Bajaj flag
   * `gifsyRejectFastTrack`; marker on the DRAFT→PENDING_GIFSY row, `isFastTrackRow`). They had NO field stage.
   */
  gifsyFastTracked: number;
  /**
   * Fast-tracked KYCs found at a FIELD status (not a path the code has today). They are EXCLUDED from the field SLA
   * (same rule as the admin dashboard's field-chain exclusion) and called out here instead of being aged.
   */
  fieldFastTrackedExcluded: number;
  /**
   * Live hierarchy (owner 2026-12-22): field-stage KYCs with NO live manager above the rep (everyone above left / is a
   * vacant login) — nobody in the field can act; Gifsy/admin action needed. Optional (absent on older callers = 0).
   */
  fieldNoActiveApprover?: number;
}

export interface PointsSection {
  /** Σ PointsLedger EARN points in the window. */
  credited: number;
  /**
   * |Σ PointsLedger REDEEM points| in the window — GROSS deductions (a ledger-movement figure; refunds are shown
   * beside it as `redemptionRefunds`, so the window's movements add up). The Program Health card shows NET instead.
   */
  redeemed: number;
  /**
   * Points refunded for failed / cancelled / returned redemption orders in the window (WalletTransaction
   * CREDIT_REVERSAL / referenceType REDEMPTION_ORDER, dated in the window). Present only when > 0.
   */
  redemptionRefunds?: number;
  /** |Σ PointsLedger EXPIRE points| in the window. */
  expired: number;
  /** Upload deductions (negative upload points) in the window, in points. Present only when > 0. */
  deductedUploads?: number;
  /** Points given back by approved "Undo deduction" requests in the window. Present only when > 0. */
  deductionsGivenBack?: number;
  /** Wallets with redeemablePoints < 0 right now. */
  negativeWallets: number;
  /** Owner D1 (2026-11-19): Σ |negative balances| — "points owed". Present only when negativeWallets > 0. */
  owedPoints?: number;
  /**
   * Reversal readiness (one engine since 2026-11-21): wallets with points history the wallet backfill has not
   * sequenced (points reversals on them are refused). Present only when > 0.
   */
  walletsNotSequenced?: number;
  /** Un-sequenced wallets the backfill BLOCKED (fix their history, re-run). Present only when > 0. */
  walletsBlocked?: number;
}

export interface FailedRedemptionRow {
  outlet: string;
  reward: string;
  reason: string;
}

export interface RedemptionsSection {
  /** RedemptionOrder.createdAt in the window. */
  requested: number;
  /** STILL OPEN (now, not windowed): orders FAILED but still holding deducted points (pointsDeducted > 0 — never refunded). */
  failedNotRefunded: number;
  /** RedemptionStatusHistory → DELIVERED in the window. */
  completed: number;
  /** RedemptionStatusHistory → FAILED in the window. */
  failed: number;
  /** The most recent failures (≤ 10). */
  failedRows: FailedRedemptionRow[];
}

export interface VouchersSection {
  /** Hubble orders → DELIVERED in the window. */
  issued: number;
  /**
   * Hubble-routed orders → FAILED in the window: voucherProvider 'Hubble' OR the no-Hubble-order refund
   * (cancelReason HUBBLE_NO_ORDER_REFUND_REASON — that path deliberately does not stamp the provider).
   * A subset of RedemptionsSection.failed.
   */
  failed: number;
  /** Hubble orders in PROCESSING whose latest PROCESSING history entry is > 30 min old (updatedAt when there is none). */
  stuckProcessing: number;
  /** Orders with an open hubbleNeedsReconcile flag right now. */
  needsReconcile: number;
  /**
   * Orders whose VOUCHER_ISSUED message (code to the member) could not be sent and has not been sent since
   * (metadata.voucherNotifyFailedAt) — any provider. Optional for older snapshots.
   */
  voucherNotifyFailed?: number;
  /** Up to 10 of those order numbers. */
  voucherNotifyFailedOrders?: string[];
}

export interface PayoutsSection {
  /** Credit batches confirmed in the window (CreditBatch.confirmedAt). */
  batchesConfirmed: number;
  /** Σ totalPoints of those batches. */
  batchPoints: number;
  /** Σ totalOutlets of those batches (the old Credits email's "Outlets" figure). */
  batchOutlets: number;
  /** Σ totalPayoutPaise of those batches (money committed). */
  batchPayoutPaise: bigint;
  /**
   * Credit payouts RECORDED as PAID in the window — CreditPayoutEntry status PAID with updatedAt in the window
   * (no app path writes a PAID entry again, so updatedAt = the UTR-apply moment; paidAt is the operator's
   * payment DATE at IST midnight and would fall in an already-sent window).
   */
  creditPaid: number;
  /** NET actually paid (gross − TDS withheld on those bank lines). */
  creditPaidPaise: bigint;
  /** Credit payouts settled ENTIRELY by TDS withholding (never sent to the bank — not paid money). */
  creditSettledByTds: number;
  creditSettledByTdsPaise: bigint;
  /** Redemption payouts SUCCESS (PayoutTransaction.completedAt in the window). */
  redemptionPaid: number;
  redemptionPaidPaise: bigint;
  /** Credit entries recorded FAILED + payout transactions → FAILED/REVERSED in the window (updatedAt). */
  failedOrReturned: number;
  /** STILL OPEN (now): credit entries FAILED (awaiting re-bank or reversal). */
  openFailedCredit: number;
  openFailedCreditPaise: bigint;
  /** STILL OPEN (now): redemption payout transactions FAILED whose order was NOT failed/refunded (needs ops). */
  openFailedRedemption: number;
  /** Credit entries downloaded for the bank file and waiting for the UTR upload (PROCESSING, now). */
  awaitingUtr: number;
  /** B-L3: NET of TDS withheld at the bank file (what the bank will actually pay). */
  awaitingUtrPaise: bigint;
}

export interface MessagesSection {
  /** OtpCode.deliveryStatus FAILED, flagged in the window. */
  otpFailed: number;
  /** MessageDeliveryReceipt channel SMS, status FAILED, flagged in the window. */
  smsFailed: number;
  /** MessageDeliveryReceipt channel WHATSAPP, status FAILED, flagged in the window. */
  whatsappFailed: number;
  /** WhatsappBroadcastRecipient status FAILED, flagged in the window. */
  broadcastFailed: number;
}

export interface VisibilitySection {
  /** VisibilityCaptureSubmission rows created in the window (incl. re-submissions). */
  submitted: number;
  /**
   * PHOTO_APPROVAL: review ACTIONS in the window that only approved photos. AMOUNT_UPLOAD (legacy): captures whose
   * current status is APPROVED and reviewedAt is in the window.
   */
  approved: number;
  /** PHOTO_APPROVAL: review ACTIONS that rejected ≥1 photo (re-take request / whole rejection). Legacy: current status. */
  rejected: number;
  /**
   * PHOTO_APPROVAL: everything still open — waiting for review (ANY month, in scope) + waiting on reps (open
   * windows). Legacy: all SUBMITTED right now. Non-zero keeps the section visible.
   */
  pending: number;
  /** PHOTO_APPROVAL only — the current IST month the month-level figures count. Absent = the legacy lines. */
  month?: string;
  /** PHOTO_APPROVAL only — reviews done in the window: one per capture per IST day (its final outcome that day). */
  reviewActions?: number;
  /** PHOTO_APPROVAL only — captures Waiting for review (Gifsy) from THIS month. */
  waiting?: number;
  /** PHOTO_APPROVAL only — every in-scope capture Waiting for review, any month (Gifsy's whole queue). */
  waitingAllMonths?: number;
  /** PHOTO_APPROVAL only — of waitingAllMonths, the ones from months before `month`. */
  waitingEarlierMonths?: number;
  /** PHOTO_APPROVAL only — captures that Need a re-take in a window still open. */
  needsRetake?: number;
  /** PHOTO_APPROVAL only — re-takes + whole rejections in a window still open (the rep can still redo them). */
  waitingOnReps?: number;
  /** PHOTO_APPROVAL only — this month's re-takes / rejections whose window has closed (final, no resubmit). */
  closedNotApproved?: number;
}

/**
 * Location compliance in the window (LOCATION-GATE.md): sales-rep KYCs (by submittedAt, board-photo fix) and visibility
 * capture submissions (by createdAt). Loaded and shown ONLY for tenants with features.requireLocation ON.
 */
export interface LocationSection {
  /** features.requireLocation for this tenant. */
  requireLocation: boolean;
  kycs: number;
  captures: number;
  /** KYCs + captures saved with no GPS fix. */
  noGps: number;
  /** KYCs + captures whose fix was worse than ±50 m. */
  poorAccuracy: number;
  /** "Outside the 200 m fence" refusals recorded in the window (recorded only while requireLocation is ON). */
  blockedOutside: number;
}

export interface SalesOpenMonth {
  /** 'YYYY-MM'. */
  month: string;
  /** SalesMonthStatus.lastAppliedAt (UTC-ms) or null when never applied. */
  lastAppliedAtMs: number | null;
  /** Targets written after the last apply (same rule as SalesMonthsService). */
  targetsChangedSinceApply: boolean;
}

export interface SalesImportSection {
  /** Imports that reached READY in the window (finishedAt). */
  processed: number;
  /** Imports that went FAILED in the window (finishedAt — the retention purge bumps updatedAt). */
  failed: number;
  /** STILL OPEN (now): FAILED imports with no READY import created after them (not superseded). */
  failedOpen: number;
  /** OPEN months (last 6, not future), newest first. */
  openMonths: SalesOpenMonth[];
}

/**
 * Current-month billing progress for the tenant's report KPI — the SAME numbers as the admin "Billing progress"
 * dashboard card (`loadBillingProgress` + `summarizeBillingProgress`, unfiltered): approved-KYC outlets only (owner
 * 2026-12-09 "approved only everywhere"), with the not-approved count shown.
 */
export interface BillingSection {
  /** 'YYYY-MM' (the current IST month). */
  month: string;
  /** The report KPI's label; null = the tenant has no enabled KPI (the card is hidden on the dashboard too). */
  kpiLabel: string | null;
  /** Data date (YYYY-MM-DD) the figures run to; null = no sales uploaded for the month. */
  asOf: string | null;
  /** Live-roster outlets with a positive target for the KPI. */
  withTarget: number;
  /** Of `withTarget`: outlets with no (or net-negative) billing yet — the NOT_STARTED bucket. */
  notStarted: number;
  /** Live outlets in the KPI's scope with no target (not counted). */
  noTarget: number;
  /** Live outlets outside the KPI's applies-to scope (not counted). */
  notCovered: number;
  /** Positive-target rows whose outlet is not in the live roster (not counted). */
  targetsOutsideRoster: number;
  /** Live outlets whose KYC is not approved — left out of every figure above (approved-KYC only). Older rows: absent. */
  kycNotApproved?: number;
}

/**
 * Gifsy-wide Voucher Dispersal (GIFSY-run Excel → Hubble → WhatsApp campaigns; not tied to a tenant — the
 * WhatsApp receipts are written under the platform tenant 'gifsy', so no tenant section can see them).
 */
export interface VoucherDispersalSection {
  /** Rows → BOUGHT in the window (boughtAt). */
  bought: number;
  /** Rows → BUY_FAILED in the window (updatedAt). */
  buyFailed: number;
  /** BOUGHT rows whose WhatsApp is FAILED / UNKNOWN, recorded in the window (updatedAt). */
  messageFailed: number;
  /** QUEUED + BUYING + PENDING_RECONCILE right now (the campaign screen's "pending"). */
  pending: number;
  /** Of `pending`: PENDING_RECONCILE rows past the 2 h retry gate (an admin may Retry now). */
  pendingRetryable: number;
  /** STILL OPEN (now): rows in BUY_FAILED (a Retry moves a row out of BUY_FAILED). */
  buyFailedOpen: number;
  /** STILL OPEN (now): BOUGHT rows whose WhatsApp is FAILED / UNKNOWN (a Resend clears the status). */
  messageFailedOpen: number;
  /** NOW: campaigns whose spent + with-Hubble + failed-may-complete money exceeds the budget (queued not counted). */
  overBudgetCampaigns?: number;
  /** NOW: campaigns whose status update has failed SETTLE_FAILURES_BEFORE_ALERT times in a row. */
  settleErrorCampaigns?: number;
  /** In the window: purchases Hubble BOUGHT after they had failed / been refused (row.lateCompletedAt). */
  lateCompleted?: number;
  /**
   * In the window: OPEN earlier-order alerts CREATED or WORSENED (status moved up to SUCCESS / PROCESSING / an
   * unrecognised status, or re-opened) — one per reference; never counted as spend. Split in `earlierOrderAlertsBy`.
   */
  earlierOrderAlerts?: number;
  /**
   * `earlierOrderAlerts` by what happened: Hubble activity on an EARLIER (retired) reference / on the reference of a row
   * marked "not bought" / a completed CURRENT order that could not be applied to its row; `couldNotCheck` = the lookup
   * failed and no real status is known yet.
   */
  earlierOrderAlertsBy?: VdAlertSplit;
  /** In the window: alerts RESOLVED (Hubble confirmed the order failed / there is no order) — listed apart. */
  earlierOrderAlertsResolved?: number;
  /** NOW: every OPEN order alert, of any age — stays an attention item each day until resolved. */
  earlierOrderAlertsOpen?: number;
  /** `earlierOrderAlertsOpen` by what happened (same split as `earlierOrderAlertsBy`). */
  earlierOrderAlertsOpenBy?: VdAlertSplit;
  /** NOW: rows an admin marked "not bought" — CLOSED (informational; not "still failed"). */
  markedClosed?: number;
  /**
   * NOW: pending rows whose last Hubble answer was undocumented (not in `pendingRetryable`), plus FAILED rows (not
   * marked) whose LATEST lookup was an undocumented status — need Gifsy tech.
   */
  unrecognisedStatus?: number;
}

/**
 * Order alerts by what happened. `couldNotCheck` = only lookup failures so far; `noOrderUnverified` = Hubble said "no
 * order" but the canary is not verified yet (kept open, re-checked by the sweep); the rest = Hubble activity by kind.
 */
export interface VdAlertSplit {
  superseded: number;
  marked: number;
  notApplied: number;
  couldNotCheck: number;
  noOrderUnverified: number;
}

/** Client.status values. */
export type TenantStatus = 'ACTIVE' | 'ONBOARDING' | 'INACTIVE';

/**
 * Owner 2026-11-18: over-withholding is ONLY FLAGGED. The tenant's 194R retailers (current FY) from whom
 * more TDS was taken than is due for the year — count, total and the largest few (no automatic refund).
 */
export interface TdsExcessSection {
  fyLabel: string;
  excessRetailerCount: number;
  totalExcessPaise: bigint;
  /** Largest first, at most 10 (the 194R report lists them all). */
  sample: Array<{ retailer: string; excessPaise: bigint }>;
}

/**
 * Held opening balances (client migration, owner 2026-11-21) — present ONLY for tenants with any held row.
 * Owner rule (no silent pass-through): "N applied today (pts), M still waiting (pts), K failed".
 */
export interface HeldBalancesSection {
  totalRows: number;
  appliedInWindow: number;
  appliedInWindowPoints: number;
  waiting: number;
  waitingPoints: number;
  /** of `waiting`, by what each row waits for (no silent waits) */
  waitingByState?: { NOT_ON_PORTAL: number; AWAITING_KYC: number; WALLET_EMPTY: number; NEEDS_APPLY_NOW: number; AMBIGUOUS_OUTLET: number };
  /** of `waiting`: the outlet already has a wallet with activity → needs a Gifsy "Apply now" */
  waitingNeedsApplyNow: number;
  /** of `waiting`: the last automatic attempt hit a temporary error (being retried) */
  retrying?: number;
  failed: number;
  failedPoints: number;
  /** the digest window label — the line says "since the last report (<window>)", never "today" */
  windowLabel?: string;
}

/**
 * Client fund (fund reconciliation) — present only for clients with any fund set-up (an entry, a rate or settings).
 * One line: balance, committed, and LOW when under the threshold, plus the outcome of today's low-balance e-mail.
 */
export interface FundSection {
  balancePaise: bigint;
  committedPaise: bigint;
  thresholdPaise: bigint | null;
  isLow: boolean;
  hasOpening: boolean;
  /** Spend lines charged without a rate (voucher brand with no discount / payout with no agency fee). */
  missingRates: number;
  recipients: number;
  /** Today's low-balance e-mail outcome (absent when the alert run did not consider this client). */
  alert?: { status: string; error?: string; recipients?: number };
}

export interface TenantDigest {
  clientId: string;
  name: string;
  /** Client.status. A non-ACTIVE tenant is shown (with its status) only when it has activity or open items. */
  status?: TenantStatus;
  /** features.hubbleVoucherEnabled — the Vouchers section is loaded for EVERY tenant (live problems show even when off). */
  hubbleEnabled?: boolean;
  kyc: SectionResult<KycSection>;
  points: SectionResult<PointsSection>;
  redemptions: SectionResult<RedemptionsSection>;
  /** Loaded for every tenant; shown when non-empty (labelled "integration switched off" when the flag is off). */
  vouchers?: SectionResult<VouchersSection>;
  payouts: SectionResult<PayoutsSection>;
  /** 194R TDS taken in excess (flag only). */
  tds?: SectionResult<TdsExcessSection>;
  /** Held opening balances — present only for tenants with any held row (or when the section failed to load). */
  heldBalances?: SectionResult<HeldBalancesSection>;
  /** Client fund — present only for clients with a fund set-up (or when the section failed to load). */
  fund?: SectionResult<FundSection>;
  /**
   * "Invoices without GST" (KYC-GOV-REGISTRATION §14-3): outlets invoiced without GST in the window because a
   * group-GSTIN check failed — present only when there were any (or when the section failed to load).
   */
  invoiceGstFlags?: SectionResult<import('./invoice-gst-flags-digest').InvoiceGstFlagsSection>;
  messages: SectionResult<MessagesSection>;
  /** Present ONLY for tenants with the visibilityEnabled setting ON. */
  visibility?: SectionResult<VisibilitySection>;
  /** Present ONLY for tenants with features.requireLocation ON. */
  location?: SectionResult<LocationSection>;
  /** Present ONLY for tenants with features.salesImport. */
  salesImport?: SectionResult<SalesImportSection>;
  /** Present ONLY for tenants with features.salesImport (its own try/catch — a failure never hides Sales Import). */
  billing?: SectionResult<BillingSection>;
}

export interface DigestInput {
  window: DigestWindow;
  /** Date the digest is sent, e.g. "13 Nov 2026" (IST). */
  dateLabel: string;
  tenants: TenantDigest[];
  /** Gifsy-wide OTP delivery failures in the window: pre-login (no user) + Gifsy staff users (clientId 'gifsy'). */
  gifsyOtpFailed?: SectionResult<{ preLogin: number; gifsyStaff: number }>;
  /**
   * Gifsy-wide sign-in security in the window (auth refresh, 2026-11-20): refresh-token reuse kills,
   * repeated never-used-successor handbacks for one user (possible shared stolen session), and failed
   * first-use marks (the lenient handback stays open until they land). Hidden when all zero.
   */
  authEvents?: SectionResult<{
    reuseKills: number;
    repeatedHandbacks: number;
    firstUseMarkFailures: number;
    /** Background handback audit writes that failed (AUTH_EVENT handback_audit_failed). */
    handbackAuditFailures?: number;
    /** Post-grace replays refused because the device fingerprint was UNKNOWN (no alarm; the device re-signs in). */
    deviceUnknownRefusals?: number;
    /** False when INTERNAL_PROXY_SECRET is unset / too short on the API: device binding is OFF. */
    internalSecretConfigured?: boolean;
  }>;
  /** Gifsy-wide Voucher Dispersal; hidden when every figure is zero, "couldn't load" when it failed. */
  voucherDispersal?: SectionResult<VoucherDispersalSection>;
  /**
   * Gifsy-wide notification OUTBOX "stuck" rows (incident 2026-12-23): outlet WhatsApp / SMS / app notices QUEUED, not in
   * a retry backoff, and queued more than 60 minutes ago — the push-drain scheduler is not draining (a rollback to a build
   * without the outbox drain, PUSH_WORKER_ENABLED off, the scheduler job paused). `clients` = tenant display names.
   */
  notificationOutbox?: SectionResult<{ stale: number; oldestAt: string | null; clients: string[] }>;
  /**
   * Run-level problems (a shared loader failed, the window was capped, …). Each is rendered in a red
   * "This digest is incomplete" box at the top and counts as an attention item.
   */
  runNotices?: string[];
  /** Informational window notes (first tracked run, manual re-run) — shown under the window, not attention. */
  windowNotes?: string[];
  /** Configured recipients DROPPED at send time (not on an allowed internal domain) — named in the footer. */
  droppedRecipients?: string[];
  /** Shared inputs that failed (tenant list, holidays, SLA targets, run history): stable key + label. */
  sharedFailures?: Array<{ key: string; label: string }>;
  /** "This email repeats <from–to> because the <date> digest was incomplete (…)" — shown at the top. */
  repeatNotice?: string;
  /** The longest run of consecutive incomplete digests for the same section (≥ 3 → "INCOMPLETE N days"). */
  incompleteStreak?: { runs: number; sections: string[] };
}

/** The rendered digest. */
export interface DigestResult {
  key: ReportKey;
  subject: string;
  html: string;
  /** Tenants with at least one "needs attention" item. */
  tenantsNeedingAttention: number;
  /** Total attention EVENTS across tenants + Gifsy-wide (a merged window + still-open bullet counts max of the two). */
  attentionItems: number;
  /** Everything that failed to load (any entry = a DEGRADED run). */
  failedSections: Array<{ key: string; label: string }>;
  /** Gifsy-wide (not tenant) attention items: voucher dispersal, Gifsy-wide OTP failures, run notices. */
  gifsyWideItems: number;
  /** Non-ACTIVE tenants left out because they had no activity and no open items (named in the email). */
  hiddenTenants: number;
}
