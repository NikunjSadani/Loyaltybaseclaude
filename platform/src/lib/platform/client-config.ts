/**
 * ClientConfig — the single source of truth for everything that varies
 * between platform clients (tenants).
 *
 * Rules:
 *  - All fields are set by GIFSY_ADMIN only.
 *  - CLIENT_ADMIN reads this config but cannot write any part of it.
 *  - Pure helper functions here have no side-effects and are fully testable.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Feature flags
// ─────────────────────────────────────────────────────────────────────────────

export interface FeatureFlags {
  // Modules — entire sections of the product
  visibilityInvoiceModule: boolean;
  kycApprovalFlow: boolean;
  campaignEnrollmentForm: boolean;  // Open/mixed campaigns with enrollment forms
  salesTeamApp: boolean;
  walletModule: boolean;
  referralModule: boolean;

  // Behaviours
  // KYC: when a rep ticks "shop board name & address proof name do not match", WAIVE the
  // Address Proof upload (no self-declaration doc). Deoleo-only; runtime behaviour flag,
  // NOT a gifsy-console module toggle (excluded from FeatureKey below).
  kycAddressProofWaiver: boolean;
  // KYC: offer the "SO Declaration" enrollment flow (owner won't share documents — the full
  // enrollment is still captured, but PAN/GST/GST-certificate/address-proof become optional and
  // the SO + ASM sign a declaration). Bajaj-only; runtime behaviour flag, NOT a console module
  // toggle (excluded from FeatureKey below). See platform/docs/plans/SO-DECLARATION-KYC.md.
  soDeclarationKyc: boolean;
  // Outlet master: offer optional Latitude/Longitude columns in the outlet-master upload +
  // download template (written to the existing Outlet.latitude/longitude). Bajaj-only; runtime
  // behaviour flag, NOT a console module toggle (excluded from FeatureKey below).
  outletMasterGeo: boolean;
  // Redemption Payouts: when ON, a partner with no PAN on file is NOT excluded from a payout batch.
  // They are paid the full amount; the TDS at the no-PAN rate is a company-borne liability shown in
  // the TDS reports as "NO PAN ON FILE". Bajaj-only; runtime behaviour flag, NOT a console module
  // toggle (excluded from FeatureKey below).
  allowPayoutWithoutPan: boolean;
  // KYC routing: when ON, a rep's corrected resubmission of a KYC that GIFSY rejected AFTER the
  // managers had approved it goes straight to GIFSY (PENDING_GIFSY), skipping manager approval.
  // SO Declaration KYCs still go through the managers. Bajaj-only; runtime behaviour flag, NOT a
  // console module toggle (excluded from FeatureKey below). Default OFF; Deoleo stays OFF.
  gifsyRejectFastTrack: boolean;
  // KYC Government Registration Document choice: when ON, reps pick GST Certificate (default) / FSSAI / Trade /
  // Shop & Establishment / Udyam / Others; PAN becomes compulsory (SO Declaration: optional). Runtime behaviour flag,
  // NOT a console module toggle (excluded from FeatureKey below). Default OFF; Deoleo stays OFF.
  // See docs/plans/KYC-GOV-REGISTRATION-DESIGN.md.
  kycGovRegistrationDoc: boolean;
  // Location gate ("no location, no use"): when ON, a sales rep cannot start or submit a KYC or a visibility
  // capture until the site's location permission is granted AND a real GPS fix arrives; the API also refuses a
  // submission without a fix. Runtime behaviour flag, NOT a console module toggle (excluded from FeatureKey below).
  // Default OFF; Deoleo stays OFF. See docs/plans/LOCATION-GATE.md.
  requireLocation: boolean;
  selfEnrollmentAllowed: boolean;   // Partners can self-accept schemes
  nonKycOutletCampaigns: boolean;   // Campaigns can target non-KYC outlets
  multiLevelApproval: boolean;      // ≥2 approval levels in hierarchy
  // Gate for RBAC route enforcement — see lib/rbac/require-permission.ts;
  // only active when env RBAC_ENFORCEMENT=true (the global master switch).
  rbacEnforcement: boolean;
  // Hubble Money auto-issuance: when ON, a confirmed GIFT_CARD redemption whose catalogue
  // item carries a Hubble productId auto-issues the Amazon Pay voucher (Bajaj-only). This IS
  // a gifsy-console toggle (included in FeatureKey). Default OFF; Deoleo stays OFF.
  hubbleVoucherEnabled: boolean;
  // RLP/BSC sales-dashboard outlet-type toggle: when ON, the sales-team dashboard shows the
  // RLP (SSS) / BSC (WHOLESALER) segmented control that scopes Target Achievement, the trade
  // comparison and the trend chart, and gates Visibility to RLP. Independent of outlet-type
  // RELABELING (the button text still comes from the per-tenant outlet-type displayNames). This
  // IS a gifsy-console toggle (included in FeatureKey). Default OFF; Deoleo stays OFF.
  rlpBscView: boolean;
  // Catalogue MRP-slash: when ON, each partner-rewards catalogue item that carries an MRP shows
  // that MRP converted to points (at the tenant conversion rate) as a struck-through "list price"
  // above the actual redeem points — e-commerce "was/now" framing. It is HONEST because the redeem
  // price (pointsCost) already derives from the ₹ SELLING value, not the MRP, so MRP-in-points is a
  // genuinely higher real anchor; the FE only ever shows the slash when it is strictly greater than
  // the redeem price. This IS a gifsy-console toggle (included in FeatureKey). Default OFF; Deoleo stays OFF.
  catalogueMrpSlash: boolean;
  // Partner Dashboard V2 (Trade): when ON, the partner home dashboard drops the Target-vs-Achievement
  // trend chart, enlarges the wallet points balance + Redeem CTA in the wholesaler hero, surfaces a
  // "{remaining} {unit} to go" banner in the target hero, and adds a this-month-vs-last-month primary-KPI
  // card. Bajaj trade partner UI. This IS a gifsy-console toggle (included in FeatureKey). Default OFF; Deoleo stays OFF.
  partnerDashboardV2: boolean;
  // Capture bank/UPI payout details in-flow at redemption: when ON, a wholesaler with no
  // beneficiary on file (or NEEDS_RECAPTURE) is shown a capture sheet (same form/rules as KYC)
  // at the Redeem → Cash dead-end, and those details stay hidden from Store Information until a
  // payout on them completes (paymentDetailsStatus VERIFIED). Bajaj-only. This IS a gifsy-console
  // toggle (included in FeatureKey). Default OFF; Deoleo stays OFF. See
  // platform/docs/plans/PAYMENT-DETAILS-AT-REDEMPTION-DESIGN.md.
  captureBankAtRedemption: boolean;
  // This month's offers: the switch for the WHOLE feature. When ON, the admin console shows the
  // "This Month's Offers" page (nav + /admin/offers route) where the tenant publishes display-only
  // offer tiles, AND the partner dashboard mounts the "This month's offers" section (which then
  // shows only published, currently valid tiles matching the outlet). When OFF, neither appears and
  // the partner dashboard makes no offers request. This IS a gifsy-console toggle (included in
  // FeatureKey). Default OFF; Deoleo stays OFF. See platform/docs/plans/OFFER-TILES-PLAN.md.
  offerTiles: boolean;
  // Sales Import (DMS invoice-line file → importer-owned monthly KPI achievements). When ON, the admin
  // console shows the Sales Import pages (upload, preview/apply per month, month close, column mapping
  // and KPI definitions). The backend 403s every Sales Import route when OFF. This IS a gifsy-console
  // toggle (included in FeatureKey). Default OFF; Deoleo stays OFF. See
  // platform/docs/plans/SALES-IMPORT-PIPELINE-PLAN.md.
  salesImport: boolean;
  // Wallet "Incl. Activation" note: when ON, a WHOLESALER partner's wallet Lifetime Payout card shows a small
  // "Incl. Activation" line under the "Lifetime Payout" label (their lifetime payout includes activation
  // payouts). Display-only; retailers never see it. This IS a gifsy-console toggle (included in FeatureKey).
  // Default OFF; Bajaj ON (owner 2026-11-19); Deoleo stays OFF.
  wholesalerPayoutInclActivation: boolean;
  // Help & videos: when ON, the sales app Profile and the partner app Profile show a "Help & videos" entry (short
  // how-to videos + numbered steps authored per tenant in the Gifsy console). This IS a gifsy-console toggle
  // (included in FeatureKey). Default OFF; Deoleo stays OFF. See platform/docs/plans/HELP-VIDEOS.md.
  helpVideos: boolean;
  // Scratch cards (D25-1, owner-approved 2026-11-30; SCRATCH-CARD-MODULE-DESIGN.md §7.3). `scratchCards` turns the
  // tenant's scratch module on (staff routes 404 and outlet links stop when OFF); `scratchOnly` marks a scratch-only
  // client (its staff land on /scratch and the other menus are hidden). Set in clients.features. These ARE
  // gifsy-console toggles (included in FeatureKey — owner-approved platform-wide 2026-11-30, plan F5); the backend
  // refuses scratchOnly ON unless scratchCards is ON. Default OFF; Deoleo/Bajaj stay OFF.
  scratchCards: boolean;
  scratchOnly: boolean;
  // "Hide the tier from reps and outlets" (owner-approved 2026-12-07, TENANT-SCOPED — Pladis first): when ON the lowest
  // sales rung (SALES_ISR) and the outlet page never see a card's club / tier; SO and above, HO, Gifsy, MIS see tiers as
  // today. Gifsy-only console toggle, shown while scratchCards is ON (a scratch sub-switch). Default OFF (absent = OFF).
  // Enforced server-side (api/src/scratch/tier-visibility.ts).
  scratchHideTier?: boolean;
  // "Outlet beats + ISR mapping" (owner-approved 2026-12-07, TENANT-SCOPED — Pladis): Beat / ISR columns in the scratch
  // outlet list, redemption restricted to the mapped ISR + their managers, searchable outlet picker + blank-ID new
  // outlets. Gifsy-only scratch sub-switch. Default OFF (absent = OFF). Enforced server-side (scratch/outlets/outlet-mapping.ts).
  scratchOutletMapping?: boolean;
  // "One redemption per outlet per campaign" (owner-approved 2026-12-15, TENANT-SCOPED — Pladis): an outlet (by outlet ID,
  // or by name + beat when it has no ID) can be given cards only once in each campaign. Gifsy-only scratch sub-switch.
  // Default OFF (absent = OFF). Enforced server-side (api/src/scratch/redeem/one-redemption-per-outlet.ts).
  scratchOneRedemptionPerOutlet?: boolean;
  // "Outlet name is free text" (owner-approved 2026-12-16, TENANT-SCOPED — Pladis): the scratch outlet name has no
  // character/URL/digit-run rules; line breaks + control/invisible chars are still removed; max 100 chars. Gifsy-only
  // scratch sub-switch. Default OFF (absent = OFF). Enforced server-side (api/src/scratch/redeem/redeem.rules.ts).
  scratchFreeOutletName?: boolean;
  // Spin the Wheel (owner-approved platform-wide 2026-12-25; SPIN-WHEEL-MODULE-PLAN.md §9 P1, §14.6). `spinWheel` turns
  // the client's wheel module on; `spinOnly` marks a wheel-only client (its staff land on /wheel, everything else is
  // refused). Gifsy-console toggles; the backend refuses `spinOnly` without `spinWheel` or together with a scratch
  // switch. Default OFF (absent = OFF).
  spinWheel?: boolean;
  spinOnly?: boolean;
  // "My Team badge = ₹ sales vs target" (owner 2026-12-22, TENANT-SCOPED — Bajaj): on the sales My Team Overview, a
  // member card's % badge (and the "Lowest/Highest achievement" sort) is ₹ sales ÷ ₹ target of the card's ₹ line
  // instead of the average of the KPI %s. Runtime behaviour flag (excluded from FeatureKey). Default OFF (absent = OFF);
  // Deoleo stays OFF. Computed server-side (api/src/sales/sales.service.ts salesBadgeOf).
  teamBadgeSalesVsTarget?: boolean;

  // Partner app tab visibility (CLIENT_ADMIN cannot change these)
  partnerApp: {
    showSchemes: boolean;
    showInvoices: boolean;    // follows visibilityInvoiceModule
    showWallet: boolean;      // follows walletModule
    showTeam: boolean;
    showLeaderboard: boolean; // opt-in per tenant; Deoleo = false
  };
}

// The gifsy-console module toggles. Excludes `partnerApp` (nested) and
// `kycAddressProofWaiver` (a runtime KYC behaviour flag set via clients.features, not a
// console module) so the console's exhaustive feature Records stay to the module set.
export type FeatureKey = keyof Omit<FeatureFlags, 'partnerApp' | 'kycAddressProofWaiver' | 'soDeclarationKyc' | 'outletMasterGeo' | 'allowPayoutWithoutPan' | 'gifsyRejectFastTrack' | 'requireLocation' | 'kycGovRegistrationDoc' | 'teamBadgeSalesVsTarget'>;

// ─────────────────────────────────────────────────────────────────────────────
// Branding
// ─────────────────────────────────────────────────────────────────────────────

export interface BrandingConfig {
  displayName: string;         // "Deoleo India" — the company/legal name (consent, PDFs, emails, reports)
  /**
   * Optional short APP name (e.g. "Bajaj Loyalty Club") shown under the installed-app
   * icon, on the install prompt, tab title, sign-in heading and app headers. Unset /
   * blank → those surfaces use displayName. Read it ONLY via `appDisplayName()`.
   */
  appName?: string;
  primaryColor: string;        // hex e.g. "#16a34a"
  logoUrl: string;             // absolute or relative path
  /**
   * Optional WHITE/light wordmark for DARK brand surfaces (sales navy header,
   * desktop sidebar). When set, the dark headers render this image instead of the
   * hexagon mark + display-name text. Omit → fall back to the hexagon + text (so
   * tenants without art are unaffected). A colour wordmark for the WHITE partner
   * header is a separate field, added when that art is supplied.
   */
  wordmarkWhiteUrl?: string;
  /** Optional COLOUR/dark wordmark for LIGHT surfaces (the white partner/outlet header). */
  wordmarkColorUrl?: string;
  faviconUrl: string;
  supportEmail: string;
  supportPhone: string;
  productBrands: string[];     // ["Bertolli", "Figaro"] — used in copy/descriptions
}

// ─────────────────────────────────────────────────────────────────────────────
// Partner classes
// ─────────────────────────────────────────────────────────────────────────────

export interface PartnerClassConfig {
  key: string;            // system key — "GOLD", "SILVER" etc.
  displayName: string;    // what partners see — can be overridden per client
  color: string;          // hex or Tailwind class token
  order: number;          // 1 = highest tier
}

// ─────────────────────────────────────────────────────────────────────────────
// Approval hierarchy
// ─────────────────────────────────────────────────────────────────────────────

export interface ApprovalLevelConfig {
  roleKey: string;               // "L1", "L2", "L3"
  displayName: string;           // "Sales Officer", "Regional Sales Manager"
  shortName: string;             // "SO", "RSM"
  canInitiateKyc: boolean;
  canApproveKyc: boolean;
  canViewAllOutlets: boolean;    // vs. only their assigned outlets
}

export interface ApprovalHierarchyConfig {
  levels: ApprovalLevelConfig[];
  kycAutoApproveBelowCreditLimit?: number;  // ₹ — null = always manual
  requireGifsyFinalApproval: boolean;       // Gifsy must sign off after all levels
}

// ─────────────────────────────────────────────────────────────────────────────
// Notifications (MSG91)
// ─────────────────────────────────────────────────────────────────────────────

export interface NotificationsConfig {
  /** Stored server-side only — never sent to the browser */
  msg91AuthKey: string;
  whatsappSenderId: string;   // client's registered WA Business number
  smsSenderId: string;        // DLT-registered 6-char sender ID
  templateIds: {
    schemePublished: string;
    enrollmentConfirm: string;
    otpVerification: string;
    kycApproved: string;
    kycRejected: string;
    payoutGenerated: string;
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Invoicing
// ─────────────────────────────────────────────────────────────────────────────

export interface InvoicingConfig {
  /** Always "Tech Gifsy Solutions Limited" — immutable at platform level */
  sellerLegalName: string;
  sellerGstin: string;
  sellerState: string;         // drives IGST vs CGST+SGST split
  sellerAddress: string;
  sellerPan: string;
  bankName: string;
  bankAccountNumber: string;
  bankIfsc: string;
  bankBranch: string;
  invoicePrefix: string;       // e.g. "TGSL-VIS" for Deoleo, "TGSL-CLB" for Client B
  sacCode: string;             // Service Accounting Code for GST
}

// ─────────────────────────────────────────────────────────────────────────────
// Wallet defaults
// ─────────────────────────────────────────────────────────────────────────────

export interface WalletConfig {
  defaultHoldingPeriodDays: number;
  pointsExpiryDays: number | null;      // null = points never expire
  minRedemptionAmount: number;          // ₹
  redemptionModes: ('UPI' | 'NEFT' | 'RTGS' | 'IMPS')[];
  pointsToRupeeRatio: number;           // e.g. 1.0 → 1 point = ₹1
}

// ─────────────────────────────────────────────────────────────────────────────
// Root ClientConfig
// ─────────────────────────────────────────────────────────────────────────────

export interface ClientConfig {
  /** URL-safe lowercase identifier — drives subdomain routing */
  slug: string;
  /**
   * Custom/branded hostnames that resolve to this tenant, in addition to the
   * default `<slug>.gifsy.in`. Use this when the customer-facing domain differs
   * from the slug — e.g. Deoleo (slug `deoleo`) is served at `deoleoloyalty.gifsy.in`.
   * Full lowercase hostnames (no port). Optional. (Long-term this becomes a
   * `clients.domains` column — see POST-GO-LIVE-BACKLOG §A.)
   */
  domains?: string[];
  /** Internal display name used in GIFSY super-admin */
  internalName: string;
  status: 'ACTIVE' | 'INACTIVE' | 'ONBOARDING';
  onboardedAt: string;   // ISO date string

  branding: BrandingConfig;
  features: FeatureFlags;
  partnerClasses: PartnerClassConfig[];
  approvalHierarchy: ApprovalHierarchyConfig;
  notifications: NotificationsConfig;
  invoicing: InvoicingConfig;
  wallet: WalletConfig;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure helper functions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true if the given feature flag is enabled for this client.
 * CLIENT_ADMIN can read this but cannot write it.
 */
export function isFeatureEnabled(config: ClientConfig, key: FeatureKey): boolean {
  return !!(config.features as unknown as Record<string, boolean>)[key];
}

/**
 * Returns the approval level config for a given roleKey, or null if not found.
 */
export function getApprovalLevel(
  config: ClientConfig,
  roleKey: string,
): ApprovalLevelConfig | null {
  return config.approvalHierarchy.levels.find((l) => l.roleKey === roleKey) ?? null;
}

/**
 * Returns the partner class config for a given key (e.g. "GOLD"), or null.
 */
export function getPartnerClass(
  config: ClientConfig,
  key: string,
): PartnerClassConfig | null {
  return config.partnerClasses.find((c) => c.key === key) ?? null;
}

/**
 * Validates a ClientConfig and returns an array of human-readable error strings.
 * Empty array = valid.
 */
export function validateClientConfig(config: ClientConfig): string[] {
  const errors: string[] = [];

  if (!config.slug.trim()) {
    errors.push('slug is required and must not be empty.');
  } else if (!/^[a-z0-9-]+$/.test(config.slug)) {
    errors.push('slug must be lowercase alphanumeric with hyphens only.');
  }

  if (!config.branding.displayName.trim()) {
    errors.push('branding.displayName is required.');
  }

  if (!/^#[0-9a-fA-F]{6}$/.test(config.branding.primaryColor)) {
    errors.push('branding.primaryColor must be a valid 6-digit hex color (e.g. #16a34a).');
  }

  if (config.approvalHierarchy.levels.length === 0) {
    errors.push('approvalHierarchy must have at least one level.');
  }

  if (config.partnerClasses.length === 0) {
    errors.push('At least one partner class must be defined.');
  }

  if (!config.invoicing.sellerLegalName.trim()) {
    errors.push('invoicing.sellerLegalName is required.');
  }

  if (!config.invoicing.sellerGstin.trim()) {
    errors.push('invoicing.sellerGstin is required.');
  }

  return errors;
}

// ─────────────────────────────────────────────────────────────────────────────
// CSS variable builder
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Derives --brand-primary-dark (15% darker) and --brand-primary-light
 * (90% lighter / tint) from the primary hex.
 *
 * Simple implementation: darken = reduce each channel by ~15%,
 * lighten = mix 10% primary into white.
 */
function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  return '#' + [r, g, b]
    .map((v) => Math.min(255, Math.max(0, Math.round(v))).toString(16).padStart(2, '0'))
    .join('');
}

function darken(hex: string, amount = 0.12): string {
  const [r, g, b] = hexToRgb(hex);
  return rgbToHex(r * (1 - amount), g * (1 - amount), b * (1 - amount));
}

function lighten(hex: string, amount = 0.92): string {
  const [r, g, b] = hexToRgb(hex);
  // Mix with white at `amount` ratio
  return rgbToHex(
    r + (255 - r) * amount,
    g + (255 - g) * amount,
    b + (255 - b) * amount,
  );
}

/**
 * Strict 6-digit hex guard + safe fallback for the brand primary colour.
 *
 * SECURITY (AF-9): the returned CSS is injected into the root layout via
 * `<style dangerouslySetInnerHTML>` — an HTML/CSS sink. The primaryColor is
 * interpolated RAW into `--brand-primary`, so a malformed value such as
 * `red}</style><script>…` would break out of the <style> element and execute.
 * Today the value is an in-code constant (CLIENT_REGISTRY), so it is inert; but
 * once per-tenant SSR branding sources it from the DB (POST-GO-LIVE-BACKLOG §A)
 * the value becomes attacker-influenced. Sanitising HERE — at the serialisation
 * boundary — makes the sink provably safe regardless of where the colour comes
 * from: the only raw-interpolated token can ever be `#` + exactly 6 hex digits.
 * (`darken`/`lighten` already emit through `rgbToHex`, so they are inherently safe.)
 */
const HEX6_RE = /^#[0-9a-fA-F]{6}$/;
const SAFE_PRIMARY = '#16a34a';

function safePrimaryColor(raw: string | null | undefined): string {
  return raw && HEX6_RE.test(raw) ? raw : SAFE_PRIMARY;
}

/**
 * Generates a CSS `:root { ... }` block with brand variables derived from
 * the client's primaryColor.  Injected into the HTML <head> by the root layout.
 */
export function buildCssVariables(config: ClientConfig): string {
  const primary = safePrimaryColor(config.branding.primaryColor);
  return `:root {
  --brand-primary: ${primary};
  --brand-primary-dark: ${darken(primary)};
  --brand-primary-light: ${lighten(primary)};
}`;
}
