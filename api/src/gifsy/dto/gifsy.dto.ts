import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { Transform } from 'class-transformer';

/**
 * Body for POST /v1/gifsy/clients — onboard a new tenant.
 *
 * slug is the stable tenant id (used as the Client PK and throughout as
 * clientId). Every other field mirrors the wizard's OnboardingForm.
 */
export class CreateClientDto {
  /** Stable tenant slug — becomes the `id` (PK) on the Client row. */
  @IsString()
  @Matches(/^[a-z0-9-]+$/, {
    message: 'slug must be lowercase alphanumeric and hyphens only',
  })
  slug!: string;

  @IsString()
  internalName!: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'ONBOARDING', 'INACTIVE'])
  status?: 'ACTIVE' | 'ONBOARDING' | 'INACTIVE';

  // ── Branding fields (collected on wizard step 2) ──────────────────────────

  @IsOptional()
  @IsString()
  displayName?: string;

  @IsOptional()
  @IsString()
  primaryColor?: string;

  @IsOptional()
  @IsString()
  supportEmail?: string;

  @IsOptional()
  @IsString()
  supportPhone?: string;

  @IsOptional()
  @IsString()
  invoicePrefix?: string;

  // ── Feature flags (collected on wizard step 3) ────────────────────────────

  /**
   * Free-form feature-flags object — keys match the FeatureKey union in the FE
   * client-config types.  Stored as JSON on the Client row.
   */
  @IsOptional()
  @IsObject()
  features?: Record<string, boolean>;

  // ── Tenant domains (§A-DOMAIN) ────────────────────────────────────────────

  /**
   * Custom tenant hostnames to route to this tenant (each must end with
   * `.gifsy.in`). The canonical `<slug>.gifsy.in` is always seeded on create in
   * addition to whatever is listed here, so a new tenant is immediately routable.
   * Normalised (lower-cased/trimmed) and validated in the service.
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  domains?: string[];
}

/**
 * Body for PATCH /v1/gifsy/clients/:slug — edit an existing tenant.
 *
 * Every field is OPTIONAL (this is a PATCH): the service only writes fields
 * explicitly present in the body. `slug` is intentionally absent — it is the
 * Client PK and immutable. Branding/feature fields are MERGED into the existing
 * JSON blobs, never wholesale-replaced.
 */
export class UpdateClientDto {
  @IsOptional()
  @IsIn(['ACTIVE', 'ONBOARDING', 'INACTIVE'])
  status?: 'ACTIVE' | 'ONBOARDING' | 'INACTIVE';

  @IsOptional()
  @IsString()
  internalName?: string;

  // ── Branding fields (merged into the existing branding blob) ──────────────

  @IsOptional()
  @IsString()
  displayName?: string;

  /**
   * Optional short APP name (e.g. "Bajaj Loyalty Club") shown under the installed-app
   * icon, install prompt, tab title, sign-in heading and app headers. Stored as
   * `branding.appName` (trimmed). An empty / whitespace string CLEARS it (key removed →
   * those surfaces fall back to displayName). Max 40 chars after trimming (enforced in
   * the service, since the raw value may carry padding).
   */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  appName?: string;

  @IsOptional()
  @IsString()
  primaryColor?: string;

  @IsOptional()
  @IsString()
  supportEmail?: string;

  @IsOptional()
  @IsString()
  supportPhone?: string;

  @IsOptional()
  @IsString()
  invoicePrefix?: string;

  // ── Branding asset URLs (merged into the existing branding blob) ──────────
  // Persistence only — the actual bytes are uploaded via POST
  // clients/:slug/branding-asset, which writes the resulting URL through here.

  @IsOptional()
  @IsString()
  logoUrl?: string;

  @IsOptional()
  @IsString()
  wordmarkWhiteUrl?: string;

  @IsOptional()
  @IsString()
  wordmarkColorUrl?: string;

  @IsOptional()
  @IsString()
  faviconUrl?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  productBrands?: string[];

  // ── Feature flags (merged into the existing features blob) ────────────────

  @IsOptional()
  @IsObject()
  features?: Record<string, boolean>;

  // ── Notifications (deep-merged into the existing notifications blob) ───────

  /**
   * Partial notifications config. Deep-merged over the existing blob: top-level
   * keys (whatsappSenderId/smsSenderId) overlay, and `templateIds` is itself
   * deep-merged so unspecified template ids — and any msg91-related keys already
   * on the row — are never dropped.
   */
  @IsOptional()
  @IsObject()
  notifications?: {
    whatsappSenderId?: string;
    smsSenderId?: string;
    templateIds?: {
      schemePublished?: string;
      enrollmentConfirm?: string;
      otpVerification?: string;
      kycApproved?: string;
      kycRejected?: string;
      payoutGenerated?: string;
    };
  };

  // ── Tenant domains (§A-DOMAIN) ────────────────────────────────────────────

  /**
   * The complete desired set of tenant hostnames (each must end with
   * `.gifsy.in`). The service RECONCILES the stored set to match: domains not in
   * the list are removed, new ones added, and exactly one is kept primary. Omit
   * the field to leave the domain set untouched.
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  domains?: string[];
}

/**
 * Body for POST /v1/gifsy/clients/:slug/branding-asset — which branding slot the
 * uploaded image fills. Rides as a multipart form field alongside `file`.
 */
export class BrandingAssetDto {
  @IsIn(['logo', 'wordmarkWhite', 'wordmarkColor', 'favicon'])
  kind!: 'logo' | 'wordmarkWhite' | 'wordmarkColor' | 'favicon';
}

/**
 * Body for PUT /v1/gifsy/clients/:slug/wallet-settings — GIFSY-operator,
 * tenant-TARGETED write of the real per-tenant wallet money settings. Every field
 * is required (a full replace of the wallet money config — the FE always loads the
 * current values into the form and re-sends the whole set).
 *
 * These write through the SAME per-tenant stores the tenant Settings panel uses:
 *   - conversionRate         → program_settings `conversionRate` (money hot path)
 *   - pointsExpiryDays        → PointExpiryConfig default row (null = never expire)
 *   - minBankTransferAmount   → program_settings `minBankTransferAmount` (₹ floor)
 *   - minVoucherFreeAmount    → program_settings `minVoucherFreeAmount`  (₹ floor)
 *
 * conversionRate carries only a shape check here (`@IsNumber` rejects NaN/±∞); the
 * money-path floor (>= MIN_RATE 0.005) + ceiling + centi-grid snap are enforced in
 * the service so a "save" can never silently no-op below the read-layer floor.
 */
export class UpdateWalletSettingsDto {
  /** Points→₹ rate. Service enforces >= 0.005 and <= 100000, then snaps to 2 dp. */
  @IsNumber({ allowNaN: false, allowInfinity: false })
  conversionRate!: number;

  /**
   * Tenant-wide default points expiry. `null` = never expire; otherwise an integer
   * number of days in [1, 36500]. `@ValidateIf` skips the int/range checks for null.
   */
  @ValidateIf((o) => o.pointsExpiryDays !== null)
  @IsInt()
  @Min(1)
  @Max(36500)
  pointsExpiryDays!: number | null;

  /** Minimum ₹ for a bank/DBT-transfer redemption. Non-negative. */
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  minBankTransferAmount!: number;

  /** Minimum ₹ for a free-amount voucher redemption. Non-negative. */
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  minVoucherFreeAmount!: number;
}

/**
 * Body for PUT /v1/gifsy/clients/:slug/outlet-type-configs/:code.
 *
 * Every field is optional: the service only writes fields that are explicitly
 * present in the body (omitted flags retain their existing value, or the
 * all-true default if no row exists yet) — preserved from the source route.
 */
export class UpdateOutletTypeConfigDto {
  @IsOptional()
  @IsBoolean()
  isEnabled?: boolean;

  @IsOptional()
  @IsString()
  displayName?: string | null;

  @IsOptional()
  @IsBoolean()
  loyaltyEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  schemesEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  visibilityEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  payoutsEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  leaderboardEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  targetsEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  kycRequired?: boolean;

  // Per-outlet-type sales-assisted redemption ("Redeem for Outlet") eligibility. Persisted as an
  // explicit boolean when set; left unset (NULL) → preserve-today default (WHOLESALER only).
  @IsOptional()
  @IsBoolean()
  salesAssistedRedeemEnabled?: boolean;

  // Sub-Stockist KYC (platform/docs/plans/SUBSTOCKIST-KYC.md §2) — GIFSY_ADMIN-only to change (service-enforced).
  // Shape-only here; the value set + template rules (length, known placeholders) are validated in GifsyService.
  @IsOptional()
  @IsString()
  kycPolicy?: string;

  // null / '' clears it (not configured → the ASM-level approval is refused until set).
  @IsOptional()
  approverDeclarationTemplate?: string | null;
}

/**
 * Body for PUT /v1/gifsy/clients/:slug/ticket-remarks-email: `{ to: string[], cc: string[] }`
 * (empty lists clear), or the legacy `{ email }` (one address / '' / null — CC kept as is).
 * Shape is checked here; the email + list rules live in parseTicketRemarksRecipientsInput.
 */
/**
 * Body for PUT /v1/gifsy/clients/:slug/credit-deductions: `{ enabled: true | false }` — a STRICT JSON boolean.
 * The global ValidationPipe runs class-transformer with enableImplicitConversion, which would turn the STRING
 * "false" into `true` (Boolean("false")) for a `boolean`-typed field. @Transform hands the validator the RAW
 * request value instead, so "true"/"false"/1/0/null are all refused with a 400 (the service re-checks typeof too).
 */
export class SetCreditDeductionsDto {
  @Transform(({ obj }) => (obj as Record<string, unknown>)?.enabled)
  @IsBoolean({ message: 'enabled must be true or false (a JSON boolean). Nothing was changed.' })
  enabled!: boolean;
}

export class SetTicketRemarksEmailDto {
  @IsOptional()
  @IsString()
  @MaxLength(320)
  email?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(320, { each: true })
  to?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(320, { each: true })
  cc?: string[];
}
