/**
 * Outlet types — logic layer for the GIFSY platform.
 *
 * OutletType is a global master list — managed only by GIFSY_ADMIN.
 * OutletTypeClientConfig is per-tenant per-type — configurable by GIFSY_ADMIN
 * or CLIENT_ADMIN after the tenant is onboarded.
 *
 * Pure functions only — no side effects, no API calls.
 */

// ── Types ─────────────────────────────────────────────────────────────────────

export interface OutletType {
  /** Stable identifier — never changes even if the display name is updated. */
  code: string;
  /** Display label — can be changed at any time without a migration. */
  name: string;
  description: string;
  isActive: boolean;
  createdAt: string;
}

/**
 * Per-tenant configuration for one outlet type.
 * All feature flags default to true when no explicit config exists.
 */
export interface OutletTypeClientConfig {
  clientId: string;
  outletTypeCode: string;

  /** Show / hide this outlet type in the tenant's program. */
  isEnabled: boolean;
  /** Optional client-specific label override (null = use the global name). */
  displayName: string | null;

  // ── Feature flags ────────────────────────────────────────────────────────
  loyaltyEnabled: boolean;      // can earn / redeem points
  schemesEnabled: boolean;      // eligible for scheme enrolment
  visibilityEnabled: boolean;   // can submit visibility programs
  payoutsEnabled: boolean;      // can receive payouts
  leaderboardEnabled: boolean;  // appears in leaderboard rankings
  targetsEnabled: boolean;      // targets can be assigned
  kycRequired: boolean;         // KYC must be completed before activation
  salesAssistedRedeemEnabled: boolean; // a sales rep may "Redeem for Outlet" on this type's behalf
}

export type OutletTypeFeatureFlag = keyof Omit<
  OutletTypeClientConfig,
  'clientId' | 'outletTypeCode' | 'displayName'
>;

// ── Master list ───────────────────────────────────────────────────────────────

/**
 * Seeded global master list.  In production these rows live in the database;
 * this constant is used for dev / tests / initial seed.
 */
export const MASTER_OUTLET_TYPES: OutletType[] = [
  {
    code: 'SSS',
    name: 'SSS',
    description: 'Retail channel partner',
    isActive: true,
    createdAt: '2026-01-01',
  },
  {
    code: 'WHOLESALER',
    name: 'Wholesaler',
    description: 'Wholesale channel partner',
    isActive: true,
    createdAt: '2026-01-01',
  },
  {
    code: 'SUB_STOCKIST',
    name: 'Sub-Stockist',
    description: 'Sub-stockist channel partner',
    isActive: true,
    createdAt: '2026-01-01',
  },
  {
    code: 'SSS_TOT',
    name: 'SSS TOT',
    description: 'Super stockist / TOT channel partner',
    isActive: true,
    createdAt: '2026-01-01',
  },
];

// ── Per-tenant config ─────────────────────────────────────────────────────────

/**
 * Returns the default config for a (clientId, outletTypeCode) pair.
 * All features enabled, no display name override.
 */
export function defaultOutletTypeClientConfig(
  clientId: string,
  outletTypeCode: string,
): OutletTypeClientConfig {
  return {
    clientId,
    outletTypeCode,
    isEnabled: true,
    displayName: null,
    loyaltyEnabled: true,
    schemesEnabled: true,
    visibilityEnabled: true,
    payoutsEnabled: true,
    leaderboardEnabled: true,
    targetsEnabled: true,
    kycRequired: true,
    // Preserve-today default: sales-assisted redemption is on for WHOLESALER only until a Gifsy
    // admin sets it per type (matches the backend effectiveSalesRedeem / isSalesRedeemEnabledForPartner).
    salesAssistedRedeemEnabled: outletTypeCode === 'WHOLESALER',
  };
}

/**
 * Looks up the explicit config for a (clientId, outletTypeCode) pair.
 * Falls back to all-defaults if no config has been saved yet.
 */
export function getOutletTypeClientConfig(
  clientId: string,
  outletTypeCode: string,
  configs: OutletTypeClientConfig[],
): OutletTypeClientConfig {
  return (
    configs.find(
      (c) => c.clientId === clientId && c.outletTypeCode === outletTypeCode,
    ) ?? defaultOutletTypeClientConfig(clientId, outletTypeCode)
  );
}

/**
 * Returns a new config with one feature flag updated.
 * GIFSY_ADMIN and CLIENT_ADMIN are both allowed; all other roles throw.
 */
export function applyOutletTypeClientConfigUpdate(
  config: OutletTypeClientConfig,
  flag: OutletTypeFeatureFlag,
  value: boolean,
  callerRole: string,
): OutletTypeClientConfig {
  if (callerRole !== 'GIFSY_ADMIN' && callerRole !== 'CLIENT_ADMIN') {
    throw new Error(
      `Permission denied: only GIFSY_ADMIN or CLIENT_ADMIN can update outlet type config. ` +
        `Attempted by ${callerRole}.`,
    );
  }
  return { ...config, [flag]: value };
}
