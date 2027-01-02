// ─── Geo ─────────────────────────────────────────────────────────────────────

/**
 * A single geo-capture event — latitude, longitude, accuracy (metres), and ISO timestamp.
 * Captured twice during KYC enrollment:
 *   1. When the outlet board photo is taken  (boardPhotoGeo)
 *   2. When the cancelled cheque is uploaded or UPI QR is scanned  (paymentGeo)
 */
export interface GeoCapture {
  lat:      number;
  lng:      number;
  accuracy: number;  // metres
  ts:       string;  // ISO-8601
}

// ─── Enums ───────────────────────────────────────────────────────────────────

export enum UserRole {
  GIFSY_ADMIN  = 'GIFSY_ADMIN',
  CLIENT_ADMIN = 'CLIENT_ADMIN',
  MIS_USER     = 'MIS_USER',
  // Sales hierarchy — XSR → SO → ASM → RSM → ZNM → NSM
  XSR = 'XSR',  // Executive Sales Representative (field-level)
  SO  = 'SO',   // Sales Officer
  ASM = 'ASM',  // Area Sales Manager
  RSM = 'RSM',  // Regional Sales Manager
  ZNM = 'ZNM',  // Zonal National Manager
  NSM = 'NSM',  // National Sales Manager
  // Channel partners
  SSS          = 'SSS',
  WHOLESALER   = 'WHOLESALER',
  SUB_STOCKIST = 'SUB_STOCKIST',
  SSS_TOT      = 'SSS_TOT',       // SSS TOT
}

/** The four outlet types — determines reward track and KPI set */
export enum OutletType {
  SSS          = 'SSS',
  WHOLESALER   = 'WHOLESALER',
  SUB_STOCKIST = 'SUB_STOCKIST',
  SSS_TOT      = 'SSS_TOT',
}

/** POINTS = wholesaler (points → catalogue/voucher/bank), INR = all others (direct bank payout) */
export type RewardTrack = 'POINTS' | 'INR';

/** Whether a voucher has a fixed face value or the partner can enter any amount */
export enum VoucherDenominationType {
  FIXED       = 'FIXED',
  FREE_AMOUNT = 'FREE_AMOUNT',
}

export enum KYCStatus {
  NOT_STARTED            = 'NOT_STARTED',   // outlet exists; KYC not yet initiated
  NOT_INTERESTED         = 'NOT_INTERESTED', // sales agent marked outlet as not interested; outlet deactivated
  PENDING                = 'PENDING',
  DRAFT                  = 'DRAFT',          // rep submitted; awaiting outlet-owner consent-OTP before it routes to an approver
  SUBMITTED              = 'SUBMITTED',
  UNDER_REVIEW           = 'UNDER_REVIEW',
  PENDING_SO_APPROVAL    = 'PENDING_SO_APPROVAL',   // XSR submitted → awaiting SO
  PENDING_ASM_APPROVAL   = 'PENDING_ASM_APPROVAL',  // SO submitted  → awaiting ASM (or escalated from SO)
  PENDING_RSM_APPROVAL   = 'PENDING_RSM_APPROVAL',  // Escalated when ASM (or SO+ASM) has resigned
  PENDING_GIFSY          = 'PENDING_GIFSY',          // First approved → awaiting Gifsy
  APPROVED               = 'APPROVED',
  REJECTED               = 'REJECTED',
  RE_UPLOAD_REQUIRED     = 'RE_UPLOAD_REQUIRED',    // reviewer asked for a specific doc re-upload (backend-written)
  RESUBMISSION_REQUIRED  = 'RESUBMISSION_REQUIRED', // legacy alias, never written by backend; kept so old rows still render
  RE_KYC_REQUIRED        = 'RE_KYC_REQUIRED',
}

/** Roles that can submit a KYC form (field-level only) */
export type KYCSubmitterRole = 'XSR' | 'SO';

export interface ApprovalEvent {
  stage:     'FIRST_APPROVER' | 'GIFSY';
  action:    'APPROVED' | 'REJECTED';
  by:        string;
  role:      string;
  timestamp: string;
  remarks?:  string;
}

export enum RedemptionStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  DISPATCHED = 'DISPATCHED',
  DELIVERED = 'DELIVERED',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
  REVERSED = 'REVERSED',
}

export enum PayoutMode {
  UPI = 'UPI',
  BANK_TRANSFER = 'BANK_TRANSFER',
  VOUCHER = 'VOUCHER',
  GIFT = 'GIFT',
  CATALOGUE = 'CATALOGUE',
}

export enum IncentiveType {
  SALES = 'SALES',
  VISIBILITY = 'VISIBILITY',
  SECONDARY_SALES = 'SECONDARY_SALES',
  LOYALTY = 'LOYALTY',
  REFERRAL = 'REFERRAL',
  MILESTONE = 'MILESTONE',
}

export enum CalculationMethod {
  FLAT = 'FLAT',
  PERCENTAGE = 'PERCENTAGE',
  SLAB = 'SLAB',
  PER_UNIT = 'PER_UNIT',
  HYBRID = 'HYBRID',
}

export enum ChannelPartnerClass {
  GOLD = 'GOLD',
  SILVER = 'SILVER',
  BRONZE = 'BRONZE',
  PLATINUM = 'PLATINUM',
  STANDARD = 'STANDARD',
}

export enum TransactionType {
  CREDIT = 'CREDIT',
  DEBIT = 'DEBIT',
  LOCK = 'LOCK',
  UNLOCK = 'UNLOCK',
  EXPIRE = 'EXPIRE',
  REVERSE = 'REVERSE',
}

export enum WalletBucket {
  EARNED = 'EARNED',
  LOCKED = 'LOCKED',
  REDEEMABLE = 'REDEEMABLE',
  REDEEMED = 'REDEEMED',
  EXPIRED = 'EXPIRED',
}

export enum NotificationChannel {
  SMS = 'SMS',
  WHATSAPP = 'WHATSAPP',
  EMAIL = 'EMAIL',
  PUSH = 'PUSH',
}

export enum NotificationEvent {
  OTP = 'OTP',
  KYC_APPROVED = 'KYC_APPROVED',
  KYC_REJECTED = 'KYC_REJECTED',
  KYC_UNDER_REVIEW = 'KYC_UNDER_REVIEW',  // First approver accepted → partner notified
  POINTS_EARNED = 'POINTS_EARNED',
  POINTS_CREDITED = 'POINTS_CREDITED',         // KPI achievement → points credited (Wholesaler)
  POINTS_EXPIRY_WARNING = 'POINTS_EXPIRY_WARNING',
  REDEMPTION_CONFIRMED = 'REDEMPTION_CONFIRMED',
  DISPATCH_UPDATE = 'DISPATCH_UPDATE',
  PAYOUT_PROCESSED = 'PAYOUT_PROCESSED',
  PAYOUT_CONFIRMED = 'PAYOUT_CONFIRMED',       // Gifsy uploads UTR (INR outlets)
  SCHEME_LAUNCHED = 'SCHEME_LAUNCHED',
  TARGET_MILESTONE = 'TARGET_MILESTONE',
}

export enum UploadBatchStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  PARTIAL = 'PARTIAL',
}

export enum TDSSection {
  SECTION_194R = '194R',
  SECTION_194C = '194C',
}

// ─── Partner Scheme Target API type ──────────────────────────────────────────

/** Shape returned by /api/partner/targets — single source of truth for both
 *  the Targets page and the Dashboard API hydration. */
export interface ApiSchemeTarget {
  id: string;
  schemeId: string;
  schemeName: string;
  period: string;
  targetValue: number;
  achievedValue: number;
  percentage: number;
  status: string;
  incentiveEarnable: number;
}

// ─── API Response Types ───────────────────────────────────────────────────────

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
  statusCode?: number;
}

export interface PaginatedResponse<T = unknown> {
  success: boolean;
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPrevPage: boolean;
  };
  message?: string;
}

// ─── Entity Types ─────────────────────────────────────────────────────────────

export interface User {
  id: string;
  mobile: string;
  email?: string | null;
  name?: string | null;
  role: UserRole;
  partnerId?: string | null;
  clientId?: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ChannelPartner {
  id: string;
  userId: string;
  firmName: string;
  partnerClass: ChannelPartnerClass;
  gstNumber?: string | null;
  panNumber?: string | null;
  kycStatus: KYCStatus;
  tier?: string | null;
  regionId?: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface KYCDocument {
  id: string;
  partnerId: string;
  documentType: string;
  documentNumber?: string | null;
  fileUrl: string;
  status: KYCStatus;
  rejectionReason?: string | null;
  verifiedAt?: Date | null;
  verifiedBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Wallet {
  id: string;
  userId: string;
  earnedPoints: number;
  lockedPoints: number;
  redeemablePoints: number;
  redeemedPoints: number;
  expiredPoints: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface WalletTransaction {
  id: string;
  walletId: string;
  userId: string;
  type: TransactionType;
  bucket: WalletBucket;
  amount: number;
  balanceAfter: number;
  schemeId?: string | null;
  invoiceId?: string | null;
  description?: string | null;
  /** KPI that generated this transaction (earn entries only; undefined for redemptions/expiry). */
  kpiLabel?: string;
  /** Optional admin-supplied note shown under the transaction description. */
  narration?: string;
  reversedById?: string | null;
  reversalReason?: string | null;
  /** The credit reversal behind a "Credit reversed" passbook row (admin / sales views show it as a reference). */
  reversalRef?: string | null;
  createdAt: Date;
}

export interface Scheme {
  id: string;
  clientId: string;
  name: string;
  description?: string | null;
  incentiveType: IncentiveType;
  calculationMethod: CalculationMethod;
  startDate: Date;
  endDate: Date;
  holdingPeriodDays: number;
  targetValue?: number | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface SchemeSlab {
  id: string;
  schemeId: string;
  minValue: number;
  maxValue?: number | null;
  payoutValue: number;
  isOverachievement: boolean;
  createdAt: Date;
}

export interface Invoice {
  id: string;
  partnerId: string;
  schemeId?: string | null;
  uploadBatchId?: string | null;
  invoiceNumber: string;
  invoiceDate: Date;
  amount: number;
  productCategory?: string | null;
  pointsEarned?: number | null;
  isProcessed: boolean;
  processedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UploadBatch {
  id: string;
  clientId: string;
  uploadedBy: string;
  fileName: string;
  fileUrl: string;
  status: UploadBatchStatus;
  totalRecords: number;
  processedRecords: number;
  failedRecords: number;
  errorFileUrl?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Redemption {
  id: string;
  userId: string;
  walletTransactionId: string;
  payoutMode: PayoutMode;
  points: number;
  valueInPaise: number;
  status: RedemptionStatus;
  trackingNumber?: string | null;
  deliveryAddress?: RedemptionAddress | null;
  failureReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RedemptionAddress {
  line1: string;
  line2?: string;
  city: string;
  state: string;
  pincode: string;
}

export interface TDSRecord {
  id: string;
  payoutId: string;
  partnerId: string;
  pan?: string | null;
  section: string;
  grossAmountPaise: number;
  tdsRate: number;
  tdsAmountPaise: number;
  netAmountPaise: number;
  financialYear: string;
  createdAt: Date;
}

export interface OTP {
  id: string;
  userId: string;
  otp: string;
  type: string;
  expiresAt: Date;
  isUsed: boolean;
  createdAt: Date;
}

export interface NotificationTemplate {
  id: string;
  event: NotificationEvent;
  channel: NotificationChannel;
  templateBody: string;
  templateId?: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface NotificationQueue {
  id: string;
  userId: string;
  templateId: string;
  channel: NotificationChannel;
  payload: Record<string, unknown>;
  scheduledAt?: Date | null;
  sentAt?: Date | null;
  status: string;
  errorMessage?: string | null;
  createdAt: Date;
}

export interface VisibilitySubmission {
  id: string;
  partnerId: string;
  schemeId: string;
  outletId?: string | null;
  visibilityType: string;
  imageUrl: string;
  imageHash?: string | null;
  exactHash?: string | null;
  geoLat?: number | null;
  geoLng?: number | null;
  captureTime?: Date | null;
  isDuplicate: boolean;
  duplicateReason?: string | null;
  matchedSubmissionId?: string | null;
  status: string;
  pointsEarned?: number | null;
  createdAt: Date;
  updatedAt: Date;
}

// ─── Gifsy Configurable Settings ─────────────────────────────────────────────

export interface GifsySettings {
  /** Points-to-INR conversion rate. Default 1 (1 pt = ₹1). */
  pointsConversionRate:    number;
  /** Minimum ₹ amount for a bank-transfer redemption. Default 100. */
  minBankTransferAmount:   number;
  /** Minimum ₹ amount for a free-amount voucher redemption. Default 100. */
  minVoucherFreeAmount:    number;
  /**
   * Amber pace-zone threshold as a % of time elapsed. Default 10.
   *
   * Amber fires when: gap (timePct − achievedPct) ≤ timePct × (threshold / 100).
   * Example at 40% elapsed with threshold 10: amber if achievedPct ≥ 36%.
   * Lower = more stringent (smaller amber window before red).
   * Configurable per client from the admin settings panel.
   */
  paceAmberThreshold:      number;
  /**
   * Per-tenant master switch for the entire Visibility module. Default: false (OFF).
   * When false, ALL visibility capture/approval/upload surfaces are hidden in the FE
   * and the backend rejects visibility actions for this tenant. Treat missing/undefined
   * as OFF (gate with `=== true`, never `?? true`).
   */
  visibilityEnabled?: boolean;
  /**
   * Authoritative ClientConfig visibility-capture mode, surfaced via /me + /settings so the
   * sales shell (which cannot read the admin-only /admin/settings/config) can gate correctly.
   */
  visibilityCaptureMode?: 'PHOTO_APPROVAL' | 'AMOUNT_UPLOAD';
  /**
   * Per-tenant switch: whether a GSTIN is compulsory to submit KYC. Default: true
   * (GSTIN required; opt-out). Turn off only for a tenant that has genuinely
   * unregistered (no-GST) outlets. Backend-enforced; the value here drives UX only.
   */
  kycGstinRequired?:       boolean;
  /**
   * Per-tenant switch (Gifsy-set via the settings API; no UI toggle): when true, a NEGATIVE
   * POINTS value in the Credits & Payouts upload DEDUCTS points from the outlet wallet instead
   * of being an error. Default false. Gate with `=== true`. Admin-only in GET /settings.
   */
  creditUploadNegativeDeductions?: boolean;
  /**
   * Same-store growth new-outlet cut-off ('YYYY-MM-DD'; '' = not set, the default). An outlet that started billing
   * whose KYC was first approved on/after it counts as "Newly onboarded"; the rest "Restarted". Gifsy-set
   * (PUT /v1/admin/settings is GIFSY_ADMIN-only; the backend validates the date).
   */
  newOutletCutoffDate?: string;
  /**
   * Controls which redemption channels are visible in the partner rewards catalogue.
   * All three default to true. Disable any to hide that tab entirely for the tenant.
   */
  redemptionChannels?: {
    physicalGifts: boolean;
    vouchers:      boolean;
    bankTransfer:  boolean;
  };
  /** Sales team app customisations — all optional, tenant-specific */
  salesApp?: {
    /** Override label for the "View Points Ledger" quick action. Default: 'View Points Ledger' */
    ledgerLabel?: string;
    // NOTE: the former `redeemGiftWholesalerOnly` binary was replaced by the per-outlet-type
    // "Sales-Assisted Redemption" flag (OutletTypeClientConfig.salesAssistedRedeemEnabled).
    /** When true, the sales KYC form offers UPI as a payout option. Default: false (bank-only). */
    upiEnabled?: boolean;
    /** When true, the UPI ID may be typed manually (in addition to QR scan). Default: false (QR scan only). */
    upiManualEntry?: boolean;
  };
  /** Credits & Payouts bulk upload module settings */
  creditsPayouts?: {
    /** Day of month after which the previous month's upload is locked. Default 10. */
    monthCutoffDay:  number;
    /** Maximum points per outlet per upload (safety cap). Default 50000. */
    safetyCapPoints: number;
    /** Maximum INR payout per outlet per upload (safety cap). Default 100000. */
    safetyCapInr:    number;
    /** Require a second CLIENT_ADMIN to confirm an upload batch (4-eyes). Default false. */
    fourEyesEnabled: boolean;
    /** Gifsy internal email recipients notified when a client batch is confirmed. */
    notifyEmails:    string[];
  };
  /**
   * Allowed "Program Name" values for the Outlet Master upload (per-tenant, owner-editable
   * in Gifsy Settings). Replaces the former hardcoded frontend constants. The value stored
   * on each outlet stays free text — only the allowed LIST is configurable.
   * Default: ['Trade Loyalty', 'Gold Programme'].
   */
  outletPrograms?:   string[];
  /**
   * Allowed "Sub-Program" values for the Outlet Master upload (per-tenant).
   * Default: ['Premium', 'Standard', 'Economy'].
   */
  outletCategories?: string[];
  /**
   * Visibility (POSM) capture configuration (design D5/D6/D8/D10). GIFSY_ADMIN-only write.
   * REPLACE-WHOLE nested key — always send the COMPLETE object when saving.
   *   - outletScope:        OutletType.code list in scope (e.g. ['SSS','SSS_TOT']); [] = none yet.
   *   - frequencyPerMonth:  captures required per month (1..4).
   *   - allowedSalesLevels: SalesHierarchyLevel.code list allowed to capture (e.g. ['XSR','SO']).
   *   - geoFence:           { enabled, radiusMeters (1..5000, default 50) }.
   *   - programs / subPrograms (APPLIES-TO, optional): narrow by Outlet.programName / programCategory;
   *     [] = every program / sub-program. An absent key is carried over by the backend (stale-tab safety).
   * Default: { outletScope: [], frequencyPerMonth: 1, allowedSalesLevels: [], geoFence: { enabled: false, radiusMeters: 50 },
   *            programs: [], subPrograms: [] }.
   */
  visibilityConfig?: {
    outletScope:        string[];
    frequencyPerMonth:  number;
    allowedSalesLevels: string[];
    geoFence: {
      enabled:      boolean;
      radiusMeters: number;
    };
    programs?:          string[];
    subPrograms?:       string[];
    /** Visibility campaigns switch — present (true) only when ON; absent = OFF (VISIBILITY-CAMPAIGNS-DESIGN.md). */
    campaigns?:         boolean;
    /**
     * The months campaigns ran (server-owned; present only when ≥ 1 period is recorded — never on Bajaj). Kept after a
     * switch-off, so past campaign months still carry the campaign keys in the report / Excel / queue.
     */
    campaignPeriods?:   Array<{ fromMonth: string; toMonth: string | null }>;
    /**
     * The lasting "this tenant has used campaigns" marker (server-owned, owner 2027-01-02): present (true) only once the
     * switch was ever turned on — kept after a switch-off, so the Visibility Audit stays open. Never on Bajaj.
     */
    campaignHistory?:   boolean;
  };
  /**
   * Per-tenant identity/payout uniqueness policy. GIFSY_ADMIN-only write. REPLACE-WHOLE nested
   * key — always send the COMPLETE object when saving.
   *   - gst:   ALWAYS enforced (hard DB golden key) — the flag is informational; kept true.
   *   - phone: enforce phone unique ACROSS parent groups.
   *   - bank:  enforce bank account unique ACROSS parent groups.
   *   - upi:   enforce UPI id unique ACROSS parent groups.
   * PAN (not in this object) is also always enforced. Uniqueness holds ACROSS groups — siblings
   * of the same owner group may still share these values.
   * Default: { gst: true, phone: true, bank: false, upi: false }.
   */
  uniquenessPolicy?: {
    gst:   boolean;
    phone: boolean;
    bank:  boolean;
    upi:   boolean;
  };
  /**
   * The uniqueness policy as STORED (what the admin last saved). `uniquenessPolicy` above is the
   * DERIVED/enforced value (upi forced true while salesApp.upiManualEntry is on). Admin
   * display + save base MUST use this, never the derived value, so a save can't persist a
   * derived upi=true. Same shape as `uniquenessPolicy`.
   */
  uniquenessPolicyStored?: {
    gst:   boolean;
    phone: boolean;
    bank:  boolean;
    upi:   boolean;
  };
}

/**
 * Per-tenant, per-purpose MSG91 OTP template ids (program_settings `otpTemplates`). Each is ''
 * (= use the global MSG91_OTP_TEMPLATE_ID) or a 24-hex template id. Edited ONLY via the dedicated
 * GIFSY_ADMIN-only GET/PUT /api/admin/settings/otp-templates (Settings → OTP SMS templates card).
 */
export interface OtpTemplates {
  login:           string;
  redemptionSelf:  string;
  kycConsent:      string;
  redemptionSales: string;
  /** Bajaj Sub-D ASM declaration OTP (to the signing approver's own phone). */
  kycApproverDeclaration: string;
}

// ─── INR Payout Ledger Entry (Retailer / Sub-Stockist / MT) ──────────────────

export interface PayoutLedgerEntry {
  id:                string;
  period:            string;      // '2026-05'
  kpiLabel:          string;
  achievedPct:       number;
  /** Payout amount in integer paise (e.g. 10000 = ₹100.00). */
  payoutAmountPaise: number;
  uploadedAt:        string;      // ISO — when Deoleo uploaded the file
  utr?:              string;      // set by Gifsy after bank transfer
  paidAt?:           string;      // ISO date of payment
  status:            'PENDING' | 'PROCESSING' | 'PAID' | 'FAILED';
  narration?:        string;      // optional admin-supplied note shown under the row
  /** Gross before TDS — present only when TDS was withheld (payoutAmountPaise is then the NET received). */
  grossAmountPaise?: number;
  /** TDS withheld from this payout (paise) — present only when > 0. */
  tdsWithheldPaise?: number;
  /** The whole payout was withheld as TDS — ₹0 paid to the retailer (no bank transfer / UTR). */
  settledByTds?:     true;
  /** Off-portal payments register: paid OUTSIDE the portal (bank / UPI / gift), recorded by Gifsy. Always PAID. */
  offPortal?:        true;
  /** Off-portal only: paid as a gift (not money). */
  gift?:             true;
}

// ─── Wallet Balance Type ──────────────────────────────────────────────────────

export interface WalletBalance {
  earned: number;
  locked: number;
  redeemable: number;
  redeemed: number;
  expired: number;
  available: number;
  /** Negative wallets only (owner decision 2, 2026-11-19): points owed = −redeemable. */
  owedPoints?: number;
  /** Negative wallets only: the debt comes from a reversed credit (V2 over-reversal). */
  owedFromReversal?: boolean;
  /** Negative wallets only: the current below-zero stretch includes a Credits & Payouts upload DEDUCTION. */
  owedFromDeduction?: boolean;
  /** With owedFromDeduction: the deducted field names (may be empty). */
  owedDeductionFields?: string[];
}

// ─── TDS Computation Result ───────────────────────────────────────────────────

export interface TDSComputationResult {
  grossAmount: number;
  tdsRate: number;
  tdsAmount: number;
  netAmount: number;
}

// ─── Incentive Calculation Result ─────────────────────────────────────────────

export interface IncentiveCalculationResult {
  invoiceId: string;
  schemeId: string;
  pointsEarned: number;
  calculationMethod: CalculationMethod;
  breakdown: Record<string, unknown>;
}

// ─── Duplicate Check Result ───────────────────────────────────────────────────

export interface DuplicateCheckResult {
  isDuplicate: boolean;
  reason?: string;
  matchedSubmissionId?: string;
}

// ─── EXIF Validation Result ───────────────────────────────────────────────────

export interface ExifValidationResult {
  valid: boolean;
  captureTime?: Date;
  reason?: string;
}

// ─── Employee Hierarchy ───────────────────────────────────────────────────────

/** One level in a tenant's sales hierarchy configuration */
export interface TenantHierarchyLevel {
  tenantId: string;
  level: number;      // 1 = leaf (owns outlets), highest = root (no manager)
  roleCode: string;   // e.g. 'XSR', 'SO', 'NSM' — INTERNAL machine code (never renamed)
  roleLabel: string;  // display name
  isLeaf: boolean;    // can own outlets directly
  isRoot: boolean;    // no reporting manager required
  /**
   * Optional per-tenant display label shown in the UI and used as the Name/Phone
   * column-header prefix (e.g. Bajaj renames RSM→'SM', ZNM→'ZH'). Absent ⇒ roleCode
   * (Deoleo and every other tenant stay byte-identical).
   */
  displayLabel?: string;
  /**
   * Optional per-tenant ID-column header (e.g. Bajaj uses 'ISR Code', 'SO HQ').
   * Absent ⇒ `${roleCode} ID` (Deoleo and every other tenant stay byte-identical).
   */
  idHeader?: string;
}

/** An employee in the hierarchy — position-based, not person-based */
export interface HierarchyEmployee {
  id: string;                 // territory/position code: "Pune101"
  tenantId: string;
  roleCode: string;           // matched against TenantHierarchyLevel.roleCode
  roleLabel: string;          // display name
  reportsToId: string | null; // null for root (NSM)
  hierarchyPath: string;      // /NSM-01/ZNM-W1/RSM-MH/ASM-MUM/SO-MUM1/ISR-M001/
  name: string | null;        // null for placeholder positions
  mobile: string | null;      // 10 digits or null
  status: 'ACTIVE' | 'PLACEHOLDER';
  hasOutlets: boolean;        // whether this employee has outlets tagged to them
  hasSubReports: boolean;     // whether any employee directly reports to this one
}

/**
 * ZTMSE (owner 2026-12-10) — one zonal admin on the Employee hierarchy page's zonal panel (GET
 * /admin/hierarchy-config → `zonal.rows`). A zonal admin is a side position, never a HierarchyEmployee chain row.
 */
export interface HierarchyZonalRow {
  salesUserId: string;
  code: string;
  name: string | null;
  mobile: string | null;
  status: 'ACTIVE' | 'INACTIVE' | 'VACANT';
  znmCode: string | null;
  znmName: string | null;
  zoneStatus: 'OK' | 'NO_ZONE' | 'ZNM_INACTIVE' | 'ZNM_REMOVED' | 'ZNM_INVALID';
  nsmCode: string | null;
  nsmName: string | null;
  cardsHeld: number;
}

/** The zonal panel block (absent when the tenant has not turned the level on and may not). */
export interface HierarchyZonalPanel {
  enabled: boolean;
  /** The client's label for the role, e.g. "ZTMSE". */
  label: string;
  rows: HierarchyZonalRow[];
  /** IDs of removed zonal admins — the chain upload refuses them ("use a new ID"). */
  removedCodes?: string[];
  /** What the role is used for; sent only when Spin the Wheel is on (absent = scratch cards, the original wording). */
  usedFor?: Array<'SCRATCH_CARDS' | 'SPIN_WHEEL'>;
}

/** Raw row parsed from the hierarchy upload Excel */
export interface EmployeeUploadRow {
  rowNum: number;
  hierarchy: string;
  employeeId: string;
  employeeName: string;
  employeePhone: string;
  reportingManagerHierarchy: string;   // blank for root
  reportingManagerEmployeeId: string;  // blank for root
}

/** Validation result for one row in the upload */
export interface EmployeeRowValidationResult {
  rowNum: number;
  employeeId: string;
  status: 'OK' | 'ERROR' | 'WARNING';
  errors: string[];
  warnings: string[];
  /** CREATE = new employee; UPDATE_INFO = only name/phone changed;
   *  UPDATE_HIERARCHY = role or reporting manager changed; SKIP = blank row */
  action: 'CREATE' | 'UPDATE_INFO' | 'UPDATE_HIERARCHY' | 'SKIP';
}

/** Full result of validating an employee upload file */
export interface EmployeeUploadValidationResult {
  headerError: string | null;
  rows: EmployeeRowValidationResult[];
  hasErrors: boolean;
  canProceed: boolean;
  summary: {
    total: number;
    creates: number;
    updates: number;
    errors: number;
  };
}

// ─── Hierarchy Chain Upload (denormalized 18-column format) ──────────────────

/**
 * A parse-phase error from the 18-column hierarchy chain format.
 * Each error carries the affected row numbers and a plain-English message
 * suitable for the Remarks column in the downloadable error report.
 */
export interface HierarchyChainRowError {
  type:
    | 'MISSING_ID'       // B1-B3: a required ID column is blank in this row
    | 'DUPLICATE_XSR'    // C1: same leaf ID appears in more than one row
    | 'SELF_REFERENCE'   // C3: same ID value in two level columns of the same row
    | 'INVALID_PHONE'    // B4: a phone column is non-blank but not exactly 10 digits
    | 'NAME_CONFLICT'    // A1: same employee ID, different names across rows
    | 'PHONE_CONFLICT'   // A2: same employee ID, different phone numbers across rows
    | 'LEVEL_CONFLICT'   // A3: same employee ID, different role across rows
    | 'PARENT_CONFLICT'  // A4: same employee ID, different reporting manager across rows
    | 'BLANK_CONFLICT';  // A5: same employee ID, a cell (name/phone) blank in some rows but filled in others
  /** All row numbers (1-based, row 1 = header) affected by this error */
  rowNums: number[];
  /** The employee ID at the centre of the conflict; empty string for MISSING_ID */
  employeeId: string;
  /** Plain-English description — written into the Remarks column of the error report */
  message: string;
}

/** Full result of parsing the denormalized 18-column hierarchy chain format */
export interface HierarchyChainParseResult {
  /** Non-null when the column headers do not match the expected 18-column layout */
  headerError: string | null;
  /** All parse-phase errors found across the entire file (full scan — never stops early) */
  chainErrors: HierarchyChainRowError[];
  /**
   * Deduplicated EmployeeUploadRow[] ready for validateEmployeeUpload.
   * Populated only when chainErrors is empty — callers should check hasErrors first.
   */
  employeeRows: EmployeeUploadRow[];
  hasErrors: boolean;
}

// ─── Outlet Upload ────────────────────────────────────────────────────────────

/** Full outlet master record created/stored in the system */
export interface OutletRecord {
  outletId:         string;   // admin-defined unique ID
  outletName:       string;
  programName:      string;   // from admin-configured program list
  programCategory:  string;   // from admin-configured category list
  outletType:       OutletType;
  beat:             string;
  distributorId:    string;   // reference only, no validation
  distributorName:  string;   // reference only
  isMetro:          boolean;  // Yes/No from upload
  city:             string;
  state:            string;
  xsrId:            string;   // leaf-level employee ID (ISR)
  // Hierarchy chain derived from xsrId via employee hierarchy table
  hierarchyL1Id:    string;   // ISR (same as xsrId)
  hierarchyL2Id:    string;   // SO
  hierarchyL3Id:    string;   // ASM
  hierarchyL4Id:    string;   // RSM
  hierarchyL5Id:    string;   // ZNM
  hierarchyL6Id:    string;   // NSM
  kycStatus:        KYCStatus;
  isActive:         boolean;
  addedDate:        string;   // ISO date string
  // Re-KYC flags (null if no re-KYC pending)
  reKycFlags?:      ReKYCFlags | null;
}

/** Which KYC fields need to be re-captured (set by admin via Re-KYC upload) */
export interface ReKYCFlags {
  outletName:       boolean;  // outlet name correction — routes through KYC approval chain
  ownerName:        boolean;
  mobileNumber:     boolean;
  gstNumber:        boolean;
  panNumber:        boolean;
  streetAddress:    boolean;
  city:             boolean;
  pincode:          boolean;
  state:            boolean;
  bankName:         boolean;
  accountHolderName: boolean;
  accountNumber:    boolean;
  ifscCode:         boolean;
  upiId:            boolean;
  gstCertificate:   boolean;  // document re-upload
  ownerPhoto:       boolean;  // document re-upload
  addressProof:     boolean;  // document re-upload
  storeBoardPhoto:  boolean;  // document re-upload
  cancelledCheque:  boolean;  // document re-upload
  selfDeclaration:  boolean;  // document re-upload (conditional)
  remarks:          string;   // admin's note to the sales team
}

/** Raw row parsed from the outlet addition upload Excel */
export interface OutletUploadRow {
  rowNum:           number;
  outletId:         string;
  outletName:       string;
  programName:      string;
  programCategory:  string;
  outletType:       string;
  beat:             string;
  distributorId:    string;
  distributorName:  string;
  metro:            string;   // raw string — "Yes" / "No" / blank
  city:             string;
  state:            string;
  zone:             string;   // optional geographic zone, e.g. "West Zone" — blank is accepted
  xsrId:            string;
  payoutMethod:     string;   // per-outlet payout MANDATE — "BANK"/"UPI"/"ANY" (case-insensitive); blank → BANK
  parentId:         string;   // parent's partnerCode (e.g. "CPP01") linking this outlet to an owner group; blank → grouping unchanged (backend no-op)
  latitude?:        string;   // optional outlet GPS latitude (decimal degrees) — only surfaced/validated when the tenant's outletMasterGeo feature is on; blank → backend leaves existing coord untouched
  longitude?:       string;   // optional outlet GPS longitude (decimal degrees) — see latitude
}

/** Validation result for one row in the outlet addition upload */
export interface OutletUploadRowResult {
  rowNum:    number;
  outletId:  string;
  status:    'OK' | 'ERROR';
  errors:    string[];
  action:    'CREATE' | 'UPDATE' | 'REACTIVATE';
  /** True when the target outlet is currently PARKED (hidden from reps). Not an error —
   *  the upsert still applies field changes — but the outlet stays hidden unless un-parked,
   *  so the UI surfaces it instead of a silent "OK". */
  parked?:   boolean;
}

/** Full result of validating an outlet addition upload file */
export interface OutletUploadValidationResult {
  headerError: string | null;
  rows:        OutletUploadRowResult[];
  hasErrors:   boolean;
  canProceed:  boolean;
  summary:     { total: number; creates: number; updates: number; reactivates: number; errors: number };
}

/** Raw row parsed from the Re-KYC flag upload Excel */
export interface ReKYCFlagRow {
  rowNum:           number;
  outletId:         string;
  // Each field: "yes" (case-insensitive) or blank → maps to boolean
  outletName:       string;  // flagged Yes = outlet name correction needed
  ownerName:        string;
  mobileNumber:     string;
  gstNumber:        string;
  panNumber:        string;
  streetAddress:    string;
  city:             string;
  pincode:          string;
  state:            string;
  bankName:         string;
  accountHolderName: string;
  accountNumber:    string;
  ifscCode:         string;
  upiId:            string;
  gstCertificate:   string;
  ownerPhoto:       string;
  addressProof:     string;
  storeBoardPhoto:  string;
  cancelledCheque:  string;
  selfDeclaration:  string;
  /** Raw "Payment details (Bank or UPI)" cell (new template; '' when absent). "Yes" opens the whole payment group. */
  paymentDetails?:  string;
  remarks:          string;
}

/** Validation result for one row in the Re-KYC flag upload */
export interface ReKYCFlagRowResult {
  rowNum:    number;
  outletId:  string;
  status:    'OK' | 'ERROR';
  errors:    string[];
  /** Non-blocking, VISIBLE notes (e.g. a non-"Yes" flag value that is ignored, a merged old column). */
  warnings?: string[];
  flagCount: number;   // how many fields are marked "yes"
}

/** Full result of validating a Re-KYC flag upload file */
export interface ReKYCFlagValidationResult {
  headerError: string | null;
  /** File-level notices shown above the rows (e.g. "This file uses the older template"). */
  notices?:    string[];
  rows:        ReKYCFlagRowResult[];
  hasErrors:   boolean;
  canProceed:  boolean;
  summary:     { total: number; flagged: number; errors: number };
}

// ─── Outlet Deactivation ──────────────────────────────────────────────────────

export interface OutletDeactivateRow {
  rowNum:   number;
  outletId: string;
}

export interface OutletDeactivateRowResult {
  rowNum:   number;
  outletId: string;
  status:   'OK' | 'ERROR';
  errors:   string[];
}

export interface OutletDeactivateValidationResult {
  headerError: string | null;
  rows:        OutletDeactivateRowResult[];
  hasErrors:   boolean;
  canProceed:  boolean;
  summary:     { total: number; deactivates: number; errors: number };
}

// ─── Outlet Park / Un-park (KYC-queue removal) ────────────────────────────────
// Same single-column ('Outlet ID') upload shape as deactivation — reuses
// OutletDeactivateRow / OutletDeactivateRowResult for parse + per-row results;
// only the summary key differs (parked / unparked vs deactivates).

export interface OutletParkValidationResult {
  headerError: string | null;
  rows:        OutletDeactivateRowResult[];
  hasErrors:   boolean;
  canProceed:  boolean;
  summary:     { total: number; parked: number; errors: number };
}

export interface OutletUnparkValidationResult {
  headerError: string | null;
  rows:        OutletDeactivateRowResult[];
  hasErrors:   boolean;
  canProceed:  boolean;
  summary:     { total: number; unparked: number; errors: number };
}

// ─── Credits & Payouts Bulk Upload Module ─────────────────────────────────────

/** Award type a field gives to a given outlet type */
export type FieldAwardType = 'POINTS' | 'PAYOUT' | 'NA';

/**
 * A configurable field (e.g. "Scheme Volume", "Visibility") in the
 * Credits & Payouts upload module. Managed by Gifsy admin.
 */
export interface CreditField {
  id:               string;
  name:             string;
  isActive:         boolean;
  /** When true, Gifsy downloads this field as a separate payout file. */
  isSeparatePayout: boolean;
  /**
   * Maps outlet type → award type for this field.
   * WHOLESALER → POINTS, SSS/SUB_STOCKIST/SSS_TOT → PAYOUT for Deoleo.
   */
  outletTypeAwards: Record<string, FieldAwardType>;
  createdAt:        string;   // ISO string — used for ordering
  order:            number;   // creation order (1-based), never changes
}

/** One parsed row from the Credits & Payouts upload */
export interface CreditUploadRow {
  rowNum:    number;
  outletId:  string;
  outletName: string;
  fieldId:   string;
  fieldName: string;
  /**
   * PAYOUT rows: integer paise (e.g. 10000 = ₹100.00).
   * POINTS rows: whole points (a count, NOT money — no ×100).
   * POINTS DEDUCTION rows (tenant setting `creditUploadNegativeDeductions` ON): a NEGATIVE whole
   * point amount (e.g. −320) — the magnitude is deducted from the outlet wallet.
   */
  amount:    number;
  /**
   * The amount exactly as typed (points, or RUPEES for PAYOUT rows) — present ONLY when the
   * parser rounded it half-up to a whole unit (e.g. 199.5 → amount 200 / 20000 paise;
   * deduction −199.5 → amount −200). Display-only.
   */
  originalAmount?: number;
  narration: string;
  awardType: 'POINTS' | 'PAYOUT';
  status:    'OK' | 'ERROR' | 'SKIP';
  errors:    string[];
  /** Human-readable reason a row was SKIP'd (NA for its outlet type, or blank/zero). Display-only. */
  skipReason?: string;
  /**
   * The field is Not Applicable (NA) for this outlet's type (a SKIP, or an ERROR for a negative value). `awardType` is a
   * placeholder on such rows — show "NA", never "POINTS" / "Deduction". Display-only (these rows are never saved).
   */
  notApplicable?: true;
}

/** Full result from parsing a Credits & Payouts upload file */
export interface CreditParseResult {
  headerError:   string | null;
  /**
   * The month the file says it is for — read from the template's title row ("Credits & Payouts Data — Oct 2026"),
   * 'YYYY-MM'; null when the title has no recognisable month (older template / hand-made file). Absent on a
   * header-error result. The upload page blocks a mismatch with the picked period and asks for a tick when null.
   */
  fileMonth?:    string | null;
  rows:          CreditUploadRow[];
  hasErrors:     boolean;
  canProceed:    boolean;
  summary: {
    total:             number;
    ok:                number;
    skipped:           number;
    errors:            number;
    /** Sum of the POSITIVE OK POINTS rows (points credited). Deductions are NOT netted in. */
    totalPoints:       number;
    /** Total payout in integer paise (e.g. 1000000 = ₹10,000.00). */
    totalPayoutPaise:  number;
    /** OK rows whose typed amount was rounded half-up to a whole unit (credits and deductions). */
    rounded:           number;
    /** Count of OK POINTS deduction rows (negative amount). Always 0 with the setting OFF. */
    deducted:          number;
    /** Sum of the deduction MAGNITUDES (a POSITIVE number of points). Always 0 with the setting OFF. */
    totalDeductedPoints: number;
  };
}

/** Status of a payout entry created from a confirmed upload */
export type PayoutEntryStatus = 'PENDING' | 'PROCESSING' | 'PAID' | 'FAILED' | 'REVERSED' | 'CANCELLED';

/** A single payout entry per outlet per field per month */
export interface CreditPayoutEntry {
  id:              string;
  batchId:         string;
  outletId:        string;
  outletName:      string;
  fieldId:         string;
  fieldName:       string;
  period:          string;   // 'YYYY-MM'
  /** Payout amount in integer paise (e.g. 10000 = ₹100.00). */
  amountPaise:     number;
  narration:       string;
  status:          PayoutEntryStatus;
  utr?:            string;
  paidAt?:         string;
  createdAt:       string;
}

/** A single points credit entry per outlet per field per month */
export interface CreditPointsEntry {
  id:        string;
  batchId:   string;
  outletId:  string;
  outletName: string;
  fieldId:   string;
  fieldName: string;
  period:    string;   // 'YYYY-MM'
  amount:    number;   // points
  narration: string;
  createdAt: string;
}

/** An uploaded and confirmed batch of credit/payout entries */
export interface CreditBatch {
  id:          string;
  period:      string;   // 'YYYY-MM'
  status:      'PENDING_CONFIRM' | 'CONFIRMED' | 'PARTIALLY_REVERSED' | 'DISCARDED';
  uploadedBy:  string;
  uploadedAt:  string;
  confirmedAt?: string;
  confirmedBy?: string;
  totalOutlets:    number;
  totalPoints:     number;
  /** Total payout in integer paise (e.g. 1000000 = ₹10,000.00). */
  totalPayoutPaise: number;
  rows:         CreditUploadRow[];
}

// ─── Bank Details Snapshot ────────────────────────────────────────────────────

/** Bank details captured at the moment a Gifsy payout file is downloaded */
export interface BankSnapshot {
  outletId:           string;
  bankName:           string;
  accountHolderName?: string;
  accountNumber:      string;
  ifscCode:           string;
  upiId:              string;
  snapshotAt:         string;   // ISO
}

// ─── Gifsy Payout Batch ───────────────────────────────────────────────────────

export type PayoutBatchStatus = 'OPEN' | 'PARTIALLY_PAID' | 'PAID' | 'FAILED';
export type PayoutGroupType   = 'STANDARD' | 'SEPARATE';

/** One row in a Gifsy payout download batch */
export interface PayoutBatchRow {
  outletId:           string;
  outletName:         string;
  phone:              string;
  bankName:           string;
  accountHolderName?: string;
  accountNumber:      string;
  ifscCode:           string;
  upiId:           string;
  kycStatus:       string;
  /**
   * Payout Amount column in the Excel file — **rupees** for human readability.
   * The service converts from paise using paiseToRupees() before building this row.
   */
  amount:          number;
  isDeactivated:   boolean;       // flag if outlet was deactivated after upload
  utrStatus:       'PENDING' | 'PAID' | 'FAILED';
  utr?:            string;
  paidAt?:         string;
  failureReason?:  string;
  entryIds:        string[];      // IDs of CreditPayoutEntry records in this row
}

/** A Gifsy-generated payout download batch (one per period + group) */
export interface PayoutBatch {
  id:            string;        // batch ID e.g. 'PB-2026-05-001'
  creditBatchId: string;        // which credit batch (or 'MULTI' if spans multiple)
  period:        string;        // 'YYYY-MM'
  groupType:     PayoutGroupType;
  fieldId?:      string;        // for SEPARATE batches
  fieldName?:    string;
  status:        PayoutBatchStatus;
  downloadedAt:  string;
  downloadedBy:  string;
  totalAmount:   number;
  bankSnapshots: BankSnapshot[];
  rows:          PayoutBatchRow[];
}

// ─── UTR Upload ───────────────────────────────────────────────────────────────

export interface UtrUploadRow {
  rowNum:     number;
  outletId:   string;
  batchId:    string;
  utr:        string;
  success:    boolean;     // true = success, false = failure
  remarks:    string;
  status:     'OK' | 'ERROR' | 'SKIP';
  errors:     string[];
  /** Operator-supplied payment date (ISO), parsed from the "Payment Date" column; drives paidAt. */
  paymentDate?: string | null;
}

export interface UtrParseResult {
  headerError: string | null;
  rows:        UtrUploadRow[];
  hasErrors:   boolean;
  canProceed:  boolean;
  summary: {
    total:       number;
    ok:          number;
    skipped:     number;
    errors:      number;
    paidCount:   number;
    failedCount: number;
  };
}

// ─── Outlet Master Row ────────────────────────────────────────────────────────
//
// One row in the Outlet Master Excel download. Covers all ~70 columns agreed
// in the product spec across 9 sections:
//   A: Identity      B: Contact/Address   C: Program/Distribution
//   D: Sales Hierarchy (6 levels)         E: Enrollment / KYC Status
//   F: KYC / Approval details             G: KYC Documents (including signature)
//   H: Banking (including accountHolder)  I: Lifecycle timestamps

export interface OutletMasterRow {
  // ── A: Identity ──────────────────────────────────────────────────────────────
  outletId:        string;
  outletCode?:     string;   // Human-readable code e.g. OUT-2026-001
  outletName:      string;
  outletType:      string;
  partnerClass?:   string;   // SSS / WHOLESALER / SUB_STOCKIST
  programName:     string;
  programCategory: string;
  beat:            string;
  isMetro:         boolean;
  latitude?:       string;   // optional outlet GPS latitude (decimal degrees) — exported only when the tenant's outletMasterGeo feature is on
  longitude?:      string;   // optional outlet GPS longitude (decimal degrees) — see latitude

  // ── B: Contact / Address ─────────────────────────────────────────────────────
  ownerName?:      string;
  phone?:          string;
  addressLine1:    string;
  addressLine2?:   string;
  city:            string;
  state:           string;
  pincode:         string;

  // ── C: Program / Distribution ────────────────────────────────────────────────
  distributorId?:   string;
  distributorName?: string;

  // ── D: Sales Hierarchy (6 levels; L1 = leaf / ISR, L6 = root / NSM) ─────────
  hierarchyL1Id:    string;
  hierarchyL1Name:  string;
  hierarchyL2Id:    string;
  hierarchyL2Name:  string;
  hierarchyL3Id:    string;
  hierarchyL3Name:  string;
  hierarchyL4Id:    string;
  hierarchyL4Name:  string;
  hierarchyL5Id:    string;
  hierarchyL5Name:  string;
  hierarchyL6Id:    string;
  hierarchyL6Name:  string;

  // ── E: Enrollment / KYC Status ───────────────────────────────────────────────
  kycStatus:        string;
  isActive:         boolean;
  addedDate:        string;   // ISO date
  enrolledByName?:  string;   // Sales person who enrolled the outlet

  // ── F: KYC / Approval ────────────────────────────────────────────────────────
  panNumber?:        string;
  gstNumber?:        string;
  kycApprovedAt?:    string;  // ISO
  kycRejectedAt?:    string;  // ISO
  kycRejectionReason?: string;

  // ── G: KYC Documents ─────────────────────────────────────────────────────────
  docAadhaarFront?:     string;  // URL or placeholder
  docAadhaarBack?:      string;
  docPanCard?:          string;
  docGstCertificate?:   string;
  docTradeLicense?:     string;
  docShopEstablishment?: string;
  docBankPassbook?:     string;
  docCancelledCheque?:  string;
  docSelfie?:           string;
  docBoardPhoto?:       string;  // Geo-tagged board photo
  docSignature?:        string;  // Signature URL — shown in outlet master

  // ── H: Banking ───────────────────────────────────────────────────────────────
  bankName?:            string;
  accountHolderName?:   string;
  accountNumber?:       string;
  ifscCode?:            string;
  upiId?:               string;
  paymentMode?:         string;

  // ── I: Lifecycle ─────────────────────────────────────────────────────────────
  createdAt:            string;   // ISO
  updatedAt:            string;   // ISO
  deactivatedAt?:       string;   // ISO
  reactivatedAt?:       string;   // ISO
}

// ─── Outlet Points Ledger Report ─────────────────────────────────────────────
//
// One cell in the dynamic monthly columns of the Points Ledger report.

export interface PointsLedgerMonthCell {
  monthKey: string;   // 'YYYY-MM'
  label:    string;   // 'Apr 2026'
  earn:     number;
  burn:     number;
}

/** One row in the Outlet Points Ledger Excel / on-screen report. */
export interface PointsLedgerReportRow {
  outletId:   string;
  outletName: string;

  // Sales hierarchy — P2 columns (blank in production until P2.1/2.2)
  zone?:    string;
  znmId?:   string;
  rsmId?:   string;
  asmId?:   string;
  soId?:    string;
  xsrId?:   string;

  // Distribution — P2.4 columns (blank in production until distributor entity exists)
  distributorCode?: string;
  distributorName?: string;

  // Program — P4 columns (blank in production until Program entity is defined)
  programName?:     string;
  programCategory?: string;
  outletType?:      string;

  openingBalance: number;

  /** One cell per month in the report range, aligned 1:1 with the month list, same order. */
  months: PointsLedgerMonthCell[];

  totalEarn:      number;
  totalBurn:      number;
  totalExpired:   number;
  closingBalance: number;
}

// ─── Ticket Aging Report ──────────────────────────────────────────────────────
//
// One row in the R2 Ticket Aging Excel / on-screen report.

export interface TicketAgingRow {
  ticketNumber:       string;
  subject:            string;
  category:           string;
  priority:           string;
  status:             string;
  createdByName:      string;
  assignedToName?:    string;
  createdAt:          string;            // ISO
  ageDays:            number;
  agingBucket:        string;
  firstResponseHours: number | null;     // null = no first response yet ("Pending")
  slaBreached:        boolean;
  lastUpdatedAt:      string;            // ISO
}

export interface TicketAgingSummary {
  total:      number;
  slaBreached: number;
  byBucket:   Record<string, number>;
}

// ─── KYC Approval (Gifsy bulk workflow) ──────────────────────────────────────

export type KycFieldKey =
  | 'PAYMENT'
  | 'GST_VALIDATION'
  | 'GST_DOCUMENT'
  | 'ADDRESS'
  | 'ADDRESS_DOCUMENT'
  | 'BOARD_PHOTO'
  | 'OWNER_PHOTO'

export type KycFieldDecision = 'PENDING' | 'APPROVED' | 'REJECTED'

export interface KycFieldState {
  decision: KycFieldDecision
  remark?:  string
  source?:  'EXCEL' | 'PORTAL'
}

export interface KycApprovalEntry {
  submissionId:        string
  outletCode:          string
  outletName:          string
  ownerName:           string
  mobile:              string
  partnerClass:        string
  gstNumber:           string
  panNumber:           string
  address:             string
  city:                string
  state:               string
  pincode:             string
  paymentMode:         'bank' | 'upi'
  bankName?:           string
  accountHolderName?:  string
  accountNumber?:      string
  ifscCode?:           string
  upiId?:              string
  nameMismatch?:       boolean
  boardGeo?:           { lat: number; lng: number }
  documents: {
    gstCertificateUrl?:  string
    addressDocUrl?:      string
    selfDeclarationUrl?: string
    boardPhotoUrl?:      string
    ownerPhotoUrl?:      string
    chequeUrl?:          string
  }
  fields: Record<KycFieldKey, KycFieldState>
}

export interface KycVerifyUpdate {
  submissionId: string
  fields:       Partial<Record<KycFieldKey, { decision: 'APPROVED' | 'REJECTED'; remark?: string }>>
}

export interface KycVerifyRowError {
  rowNumber:    number
  submissionId: string
  message:      string
}

export interface KycVerifyResult {
  updates: KycVerifyUpdate[]
  errors:  KycVerifyRowError[]
  summary: {
    rowsParsed: number
    fieldsSet:  number
    errors:     number
  }
}

// ─── Reversal Request ─────────────────────────────────────────────────────────

export type ReversalStatus = 'PENDING_GIFSY' | 'APPROVED' | 'REJECTED' | 'PARTIAL';

export interface ReversalRequest {
  id:              string;
  batchId:         string;
  outletId:        string;
  outletName:      string;
  fieldId:         string;
  fieldName:       string;
  period:          string;
  awardType:       'POINTS' | 'PAYOUT';
  /** Original amount in integer paise (PAYOUT) or whole points (POINTS). */
  originalPaise:   number;
  /** Requested reversal amount in integer paise (PAYOUT) or whole points (POINTS). */
  requestedPaise:  number;
  /** Approved reversal amount in integer paise (PAYOUT) or whole points (POINTS). */
  approvedPaise?:  number;
  /**
   * The portion of approvedPaise that could NOT be clawed back because the partner
   * had already redeemed those points. Always 0 for PAYOUT reversals (no wallet).
   * In integer paise (PAYOUT) or whole points (POINTS).
   */
  shortfallPaise?: number;
  requestedBy:     string;
  requestedAt:     string;
  status:          ReversalStatus;
  approvedBy?:     string;
  approvedAt?:     string;
  remarks?:        string;
}

