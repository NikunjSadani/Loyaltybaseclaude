import { clubVariableErrors, SCRATCH_HIDE_TIER_FEATURE } from '../scratch/tier-visibility';
import { scratchFlagsOf } from '../scratch/campaign-live';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ScratchOnlyClientsService } from '../scratch/scratch-only/scratch-only-clients.service';
import {
  TICKET_REMARKS_EMAIL_AUDIT,
  TICKET_REMARKS_EMAIL_KEY,
  parseTicketRemarksRecipientsInput,
  readTicketRemarksRecipients,
  ticketRemarksSettingValue,
} from '../tickets/ticket-remarks-inbox';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { AdminCoreService } from '../admin-core/admin-core.service';
import { TenantService } from '../tenant/tenant.service';
import { CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY, TenantSettingsService } from '../tenant/tenant-settings.service';
import { sniffFileType } from '../common/file-signature';
import { isLocationRequired, LOCATION_REQUIRED_FEATURE } from '../common/location-gate.helper';
import { isGovRegistrationEnabled } from '../common/gov-registration';
import {
  BRANDING_ASSET_MIME,
  brandingAssetRouteUrl,
  normaliseBrandingKey,
  toServableBrandingUrl,
} from '../storage/branding-asset';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide, isGifsyOperator } from '../common/tenant-scope';
import { GifsyTenantGrantService } from '../common/rbac/gifsy-tenant-grant.service';
import { deriveTenantCode } from '../rewards/order-number.helper';
import {
  SALES_IMPORT_RUNNER_NOT_CONFIGURED_MESSAGE,
  salesImportRunnerConfigured,
} from '../sales-import/ingest/sales-import-runner.config';
import {
  CreateClientDto,
  UpdateClientDto,
  UpdateOutletTypeConfigDto,
  UpdateWalletSettingsDto,
} from './dto/gifsy.dto';

/**
 * GIFSY platform-operator domain — ported from
 * platform/src/app/api/gifsy/clients/*. All routes are GIFSY_ADMIN-only
 * (platform super-admin) and legitimately span tenants: the client registry
 * lists every tenant, and outlet-type configs are addressed by the path slug,
 * NOT by the caller's own clientId. Role is enforced by @Roles on the
 * controller; re-checked here to preserve the source's explicit 403 guard.
 *
 * Business logic lives here; the controller is a thin HTTP adapter.
 */

const DEFAULT_FLAGS = {
  isEnabled: true,
  displayName: null as string | null,
  loyaltyEnabled: true,
  schemesEnabled: true,
  visibilityEnabled: true,
  payoutsEnabled: true,
  leaderboardEnabled: true,
  targetsEnabled: true,
  kycRequired: true,
};

const CONFIG_FIELDS = [
  'isEnabled',
  'displayName',
  'loyaltyEnabled',
  'schemesEnabled',
  'visibilityEnabled',
  'payoutsEnabled',
  'leaderboardEnabled',
  'targetsEnabled',
  'kycRequired',
  // Nullable — deliberately NOT in DEFAULT_FLAGS so it stays NULL (unset) on create unless the admin
  // sets it. The GET/PUT return the EFFECTIVE value (null → preserve-today default = WHOLESALER).
  'salesAssistedRedeemEnabled',
] as const;

/**
 * Effective per-type sales-assisted redemption flag for the API responses: an explicit stored
 * boolean wins; NULL (unset) resolves to the preserve-today default (enabled for WHOLESALER only).
 * Mirrors `isSalesRedeemEnabledForPartner` so the console UI and the enforcement agree.
 */
function effectiveSalesRedeem(stored: boolean | null | undefined, code: string): boolean {
  return stored ?? code === 'WHOLESALER';
}

/** The nested `features.partnerApp` keys (partner-app tab visibility). */
export const PARTNER_APP_KEYS = [
  'showSchemes',
  'showInvoices',
  'showWallet',
  'showTeam',
  'showLeaderboard',
] as const;

/**
 * EFFECTIVE partner-app tab values when a key is unset. MUST mirror the runtime default the
 * partner shell applies (FE `DEFAULT_CLIENT_CONFIG.features.partnerApp` via normalizeFeatures),
 * so the console never shows a value the partner app would not actually use.
 */
const PARTNER_APP_DEFAULTS: Record<(typeof PARTNER_APP_KEYS)[number], boolean> = {
  showSchemes: true,
  showInvoices: false,
  showWallet: true,
  showTeam: true,
  showLeaderboard: false,
};

/**
 * The full, coerced console projection of a tenant's `features` blob — shared by the
 * create / update / detail responses so they can never drift (a partial projection silently
 * reverts the un-echoed switches in the console until reload). Module flags + the two runtime
 * BEHAVIOUR flags (outletMasterGeo, soDeclarationKyc, allowPayoutWithoutPan) coerce a missing key to false; the nested
 * partnerApp block resolves each unset key to its effective runtime default. READ-ONLY: this
 * never writes, so a tenant's stored blob (e.g. Deoleo's) is untouched by it.
 */
function consoleFeatures(features: Record<string, unknown>) {
  const pa = (features.partnerApp ?? {}) as Record<string, unknown>;
  const partnerApp = {} as Record<(typeof PARTNER_APP_KEYS)[number], boolean>;
  for (const k of PARTNER_APP_KEYS) {
    partnerApp[k] = typeof pa[k] === 'boolean' ? (pa[k] as boolean) : PARTNER_APP_DEFAULTS[k];
  }
  return {
    visibilityInvoiceModule: !!features.visibilityInvoiceModule,
    kycApprovalFlow: !!features.kycApprovalFlow,
    campaignEnrollmentForm: !!features.campaignEnrollmentForm,
    salesTeamApp: !!features.salesTeamApp,
    walletModule: !!features.walletModule,
    referralModule: !!features.referralModule,
    selfEnrollmentAllowed: !!features.selfEnrollmentAllowed,
    nonKycOutletCampaigns: !!features.nonKycOutletCampaigns,
    multiLevelApproval: !!features.multiLevelApproval,
    rbacEnforcement: !!features.rbacEnforcement,
    hubbleVoucherEnabled: !!features.hubbleVoucherEnabled,
    rlpBscView: !!features.rlpBscView,
    catalogueMrpSlash: !!features.catalogueMrpSlash,
    partnerDashboardV2: !!features.partnerDashboardV2,
    captureBankAtRedemption: !!features.captureBankAtRedemption,
    offerTiles: !!features.offerTiles,
    salesImport: !!features.salesImport,
    wholesalerPayoutInclActivation: !!features.wholesalerPayoutInclActivation,
    helpVideos: !!features.helpVideos,
    // Scratch cards (SCRATCH-CARD-MODULE-PLAN.md F5): module switch + scratch-only client. ON iff stored === true
    // (assertValidFeatures only ever stores real booleans for these keys).
    scratchCards: features.scratchCards === true,
    scratchOnly: features.scratchOnly === true,
    // "Hide the tier from reps and outlets" (owner 2026-12-07, tenant-scoped — scratch/tier-visibility.ts). ON iff true.
    scratchHideTier: features.scratchHideTier === true,
    // "Outlet beats + ISR mapping" (owner 2026-12-07, tenant-scoped — scratch/outlets/outlet-mapping.ts). ON iff true.
    scratchOutletMapping: features.scratchOutletMapping === true,
    // "One redemption per outlet per campaign" (owner 2026-12-15, tenant-scoped — scratch/redeem/one-redemption-per-outlet.ts). ON iff true.
    scratchOneRedemptionPerOutlet: features.scratchOneRedemptionPerOutlet === true,
    // "Outlet name is free text" (owner 2026-12-16, tenant-scoped — scratch/redeem/redeem.rules.ts checkOutletName). ON iff true.
    scratchFreeOutletName: features.scratchFreeOutletName === true,
    // Runtime BEHAVIOUR flags (not console modules) — edited in the console's
    // "Behaviour flags" section through this same PATCH features path.
    outletMasterGeo: !!features.outletMasterGeo,
    soDeclarationKyc: !!features.soDeclarationKyc,
    allowPayoutWithoutPan: !!features.allowPayoutWithoutPan,
    // Bajaj: a KYC resubmitted after a GIFSY rejection (post-manager-approval) skips the managers.
    gifsyRejectFastTrack: !!features.gifsyRejectFastTrack,
    // KYC Government Registration Document choice (KYC-GOV-REGISTRATION-DESIGN.md §3). ON iff stored === true.
    kycGovRegistrationDoc: isGovRegistrationEnabled(features),
    // "No location, no use" for sales-rep KYC + visibility capture (LOCATION-GATE.md). DEFAULT ON (owner
    // 2026-11-21): absent key → ON; only an explicit false (console emergency off) is OFF.
    requireLocation: isLocationRequired(features),
    partnerApp,
  };
}

/**
 * The console-known boolean feature keys (module toggles + runtime behaviour flags). A PATCH/create
 * value for any of these MUST be a real boolean — a string "false" would be truthy at every `!!` read
 * site and silently turn the feature ON. Unknown keys are left alone (the blob carries other config).
 */
const BOOLEAN_FEATURE_KEYS = [
  'visibilityInvoiceModule', 'kycApprovalFlow', 'campaignEnrollmentForm', 'salesTeamApp', 'walletModule',
  'referralModule', 'selfEnrollmentAllowed', 'nonKycOutletCampaigns', 'multiLevelApproval', 'rbacEnforcement',
  'hubbleVoucherEnabled', 'rlpBscView', 'catalogueMrpSlash', 'partnerDashboardV2', 'captureBankAtRedemption',
  'offerTiles', 'salesImport', 'outletMasterGeo', 'soDeclarationKyc', 'kycAddressProofWaiver',
  'allowPayoutWithoutPan', 'gifsyRejectFastTrack', 'requireLocation', 'wholesalerPayoutInclActivation', 'helpVideos',
  'kycGovRegistrationDoc', 'scratchCards', 'scratchOnly', 'scratchHideTier',
  'scratchOutletMapping', 'scratchOneRedemptionPerOutlet', 'scratchFreeOutletName',
] as const;

/** Refusal when a PATCH/create would leave `scratchOnly` ON without the `scratchCards` module. */
export const SCRATCH_ONLY_NEEDS_SCRATCH_CARDS_MESSAGE =
  'Scratch-only client needs the Scratch cards module ON. Turn on "Scratch cards module" first ' +
  '(or turn off "Scratch-only client" before turning the module off).';

/**
 * Per-key diff of a tenant `features` blob for the console audit trail: `{ key: { before, after } }`
 * for every key whose value changed (absent → undefined → recorded as null). The nested
 * `partnerApp` block is diffed per sub-key as `partnerApp.<key>`. Generic for ALL feature keys.
 */
export function diffFeatureKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, { before: unknown; after: unknown }> {
  const out: Record<string, { before: unknown; after: unknown }> = {};
  const norm = (v: unknown) => (v === undefined ? null : v);
  const same = (a: unknown, b: unknown) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    if (k === 'partnerApp') {
      const b = (before.partnerApp ?? {}) as Record<string, unknown>;
      const a = (after.partnerApp ?? {}) as Record<string, unknown>;
      const isObj = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
      if (isObj(before.partnerApp ?? {}) && isObj(after.partnerApp ?? {})) {
        for (const sk of new Set([...Object.keys(b), ...Object.keys(a)])) {
          if (!same(b[sk], a[sk])) out[`partnerApp.${sk}`] = { before: norm(b[sk]), after: norm(a[sk]) };
        }
        continue;
      }
    }
    if (!same(before[k], after[k])) out[k] = { before: effectiveBefore(k, before[k]), after: norm(after[k]) };
  }
  return out;
}

/**
 * The audited "before" of a key. requireLocation is DEFAULT ON (owner 2026-11-21): an absent key was effectively
 * `true`, so the first emergency off is recorded as true → false (not null → false). Every other key: as stored.
 */
function effectiveBefore(k: string, v: unknown): unknown {
  if (k === LOCATION_REQUIRED_FEATURE && v === undefined) return true;
  return v === undefined ? null : v;
}

/** Audit metadata note when requireLocation had no stored value (its "before" is the default, not a stored value). */
export function requireLocationDefaultNote(before: Record<string, unknown>, changedKeys: string[]): Record<string, string> {
  return changedKeys.includes(LOCATION_REQUIRED_FEATURE) && before[LOCATION_REQUIRED_FEATURE] === undefined
    ? { requireLocationBefore: 'default ON (no stored value)' }
    : {};
}

function assertValidFeatures(
  incoming: Record<string, unknown> | undefined,
  existing: Record<string, unknown> = {},
): void {
  if (!incoming) return;
  for (const k of BOOLEAN_FEATURE_KEYS) {
    if (k in incoming && typeof incoming[k] !== 'boolean') {
      throw new BadRequestException(`features.${k} must be true or false.`);
    }
  }
  assertValidPartnerApp(incoming.partnerApp);
  // Integration-audit M1: switching Sales Import ON where no background processor is configured would let the tenant
  // upload files that stay QUEUED forever. Only the OFF→ON transition is refused (switching OFF, or re-sending ON for a
  // tenant already ON, is never blocked), so this is a no-op for every tenant that never asks for salesImport.
  if (incoming.salesImport === true && existing.salesImport !== true && !salesImportRunnerConfigured()) {
    throw new BadRequestException(SALES_IMPORT_RUNNER_NOT_CONFIGURED_MESSAGE);
  }
  // Scratch cards: `scratchOnly` may only be ON while `scratchCards` is ON (evaluated on the MERGED result). Checked
  // only when the request touches either key, so no other edit is ever blocked — a no-op for every existing tenant.
  if ('scratchOnly' in incoming || 'scratchCards' in incoming) {
    const pick = (k: 'scratchOnly' | 'scratchCards') => (k in incoming ? incoming[k] : existing[k]);
    if (pick('scratchOnly') === true && pick('scratchCards') !== true) {
      throw new BadRequestException(SCRATCH_ONLY_NEEDS_SCRATCH_CARDS_MESSAGE);
    }
  }
}

/**
 * Validate an incoming PATCH `features.partnerApp` (when present): a plain object whose keys are
 * the five known tab keys and whose values are booleans. Anything else is a 400 — the block is
 * read by the partner shell, so a typo'd key or a string "false" must never be persisted.
 */
function assertValidPartnerApp(incoming: unknown): void {
  if (incoming === undefined) return;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw new BadRequestException('features.partnerApp must be an object.');
  }
  for (const [k, v] of Object.entries(incoming as Record<string, unknown>)) {
    if (!(PARTNER_APP_KEYS as readonly string[]).includes(k)) {
      throw new BadRequestException(`features.partnerApp.${k} is not a known partner-app setting.`);
    }
    if (typeof v !== 'boolean') {
      throw new BadRequestException(`features.partnerApp.${k} must be true or false.`);
    }
  }
}

/**
 * The module-level feature keys counted as "modules on" in the operator
 * console (mirrors the FE clients-list `features` projection). partnerClasses
 * is intentionally absent — that World-A concept's column was dropped in S2,
 * so the console no longer surfaces a class count.
 */
const MODULE_FEATURE_KEYS = [
  'visibilityInvoiceModule',
  'kycApprovalFlow',
  'walletModule',
  'salesTeamApp',
  'referralModule',
] as const;

/**
 * Slugs a new tenant may NOT claim. `gifsy` is the platform sentinel (a tenant with
 * that slug would let its CLIENT_ADMIN mint GIFSY_ADMIN operators via the
 * platform-context role gate, and collides with the proxy's `gifsy` host handling);
 * the rest are infrastructure hostnames.
 */
const RESERVED_CLIENT_SLUGS = new Set(['gifsy', 'admin', 'api', 'platform', 'www', 'app']);

/**
 * Tenant custom domains are constrained to the platform's own zone: every routed
 * hostname must be a subdomain of `gifsy.in`. Kept as a single constant so the
 * scope can be widened later (e.g. to allow BYO apex domains) in exactly one
 * place. NOTE: `.endsWith(TENANT_DOMAIN_SUFFIX)` also rejects the bare apex
 * `gifsy.in` itself (8 chars, no leading label), which is intended.
 */
const TENANT_DOMAIN_SUFFIX = '.gifsy.in';

/** Max length of `branding.appName` (installed-app label — short so it fits under the icon). */
const APP_NAME_MAX_LENGTH = 40;

/**
 * First-label subdomains a tenant may NOT claim — platform infrastructure
 * hostnames (e.g. `api.gifsy.in`, `app.gifsy.in`). Rejecting these stops a tenant
 * from hijacking a system host by registering it as a custom domain.
 */
const RESERVED_DOMAIN_LABELS = new Set([
  'api',
  'app',
  'www',
  'platform',
  'admin',
  'status',
  'mail',
  'uat',
]);

/**
 * Maps a branding-asset `kind` (upload endpoint) to the branding-blob URL field
 * it fills — also the UpdateClientDto field name, so persistence flows through
 * the existing branding-merge update path.
 */
const BRANDING_ASSET_FIELDS = {
  logo: 'logoUrl',
  wordmarkWhite: 'wordmarkWhiteUrl',
  wordmarkColor: 'wordmarkColorUrl',
  favicon: 'faviconUrl',
} as const;

type BrandingAssetKind = keyof typeof BRANDING_ASSET_FIELDS;

/**
 * RFC-1123 hostname shape (lower-cased): dot-separated labels, each 1-63 chars of
 * [a-z0-9-] not starting/ending with a hyphen; total ≤ 253 chars.
 */
const HOSTNAME_RE =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** AuditLog.entityType for the per-client credits-upload deductions switch (entityId = client slug). */
export const CREDIT_DEDUCTIONS_AUDIT = 'CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS';

@Injectable()
export class GifsyService {
  private readonly logger = new Logger(GifsyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    // Reused to delegate the tenant-targeted wallet-settings write to the SAME
    // per-tenant settings stores the tenant Settings panel uses (never re-implemented).
    private readonly adminCore: AdminCoreService,
    private readonly tenantSettings: TenantSettingsService,
    // @Global TenantService — used to bust the resolveClient feature/status cache
    // after a console edit so a stale 5-min-cached config can't be served.
    private readonly tenant: TenantService,
    // RBAC Option-X (P5) — resolve a staff's granted tenants for the brand switcher.
    private readonly grants: GifsyTenantGrantService,
    // Scratch-only API block (⚠️ PLATFORM-WIDE, 2026-12-09): reload the scratch-only brand set at once after a client
    // create / features save, so switching `scratchOnly` takes effect immediately on this instance (others ≤ 60 s).
    // Required (security audit M4): a missing provider must fail the boot, never silently skip the invalidation.
    private readonly scratchOnly: ScratchOnlyClientsService,
  ) {}

  private assertGifsy(user: JwtPayload): void {
    // RBAC Option-X: GIFSY_STAFF (permission-gated) is a platform operator
    if (!isGifsyOperator(user)) throw new ForbiddenException('Forbidden');
  }

  /**
   * GET /v1/gifsy/security-events — platform-wide refresh-token-reuse feed (last 30
   * days), aggregated across ALL tenants. Gated by platformWide() (NOT assertGifsy):
   * an ASSUMED GIFSY operator or a CLIENT_ADMIN is rejected, because this is a
   * cross-tenant platform view that must never be served in a tenant-pinned context.
   * Accepts NO clientId param — platform-wide aggregate only.
   */
  async getSecurityEvents(user: JwtPayload) {
    if (!platformWide(user)) throw new ForbiddenException('Forbidden');

    const since = new Date(Date.now() - 30 * 864e5); // 30 days
    const where = {
      entityType: 'SECURITY_EVENT',
      action: 'LOGOUT' as const,
      metadata: { path: ['event'], equals: 'refresh_token_reuse' },
    };
    const windowed = { ...where, createdAt: { gte: since } };
    const [count, rows] = await this.prisma.$transaction([
      this.prisma.auditLog.count({ where: windowed }),
      // Same 30-day window as the count so the metric and the list can never disagree.
      this.prisma.auditLog.findMany({ where: windowed, orderBy: { createdAt: 'desc' }, take: 25 }),
    ]);

    return {
      windowDays: 30,
      count,
      events: rows.map((r) => ({
        id: r.id,
        userId: r.targetUserId ?? r.entityId,
        clientId: (r.metadata as any)?.clientId ?? null,
        at: r.createdAt,
      })),
    };
  }

  // ════════════════════════════════════════════════════════════════════════
  // WALLET SETTINGS — GIFSY-operator, tenant-TARGETED money-path config
  // (conversion rate / points-expiry / redemption floors) for :slug
  // ════════════════════════════════════════════════════════════════════════

  /** Conversion-rate ceiling — mirrors the tenant Settings panel's fat-finger guard. */
  private static readonly MAX_CONVERSION_RATE = 100000;

  /**
   * The client-detail page edits a tenant the operator is NOT assumed into, so the
   * caller-scoped `/v1/admin/settings/*` endpoints (which key off `user.clientId`)
   * can't target it. This builds a payload that re-points those SAME service methods
   * at the target tenant `slug` while preserving the operator's `sub` for audit
   * attribution. Only ever used with a GIFSY_ADMIN caller (assertGifsy gates entry).
   */
  private targetedPayload(user: JwtPayload, slug: string): JwtPayload {
    return { ...user, clientId: slug };
  }

  // ── Ticket remarks email (per client; owner-approved 2026-11-20, tenant-scoped) ─────────────
  // GIFSY_ADMIN ONLY (strict role check — a GIFSY_STAFF never reads or writes it, whatever its
  // permissions). Stored as one ProgramSetting row per tenant; every change is audit-logged and the
  // latest change is shown on the console card ("Last changed by X on date").

  private assertOwner(user: JwtPayload): void {
    if (user.role !== 'GIFSY_ADMIN') throw new ForbiddenException('Only a Gifsy Admin can manage the ticket remarks email.');
  }

  private async ticketRemarksEmailView(slug: string) {
    const [row, last] = await Promise.all([
      this.prisma.programSetting.findUnique({
        where: { clientId_settingKey: { clientId: slug, settingKey: TICKET_REMARKS_EMAIL_KEY } },
        select: { settingValue: true },
      }),
      this.prisma.auditLog.findFirst({
        where: { entityType: TICKET_REMARKS_EMAIL_AUDIT, entityId: slug },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, actor: { select: { name: true } } },
      }),
    ]);
    const { to, cc } = readTicketRemarksRecipients(row?.settingValue);
    return {
      slug,
      to,
      cc,
      // Legacy single-address field (first To) — kept so an older console build still reads it.
      email: to[0] ?? null,
      lastChange: last ? { byName: last.actor?.name ?? 'Unknown', at: last.createdAt } : null,
    };
  }

  /** GET /v1/gifsy/clients/:slug/ticket-remarks-email */
  async getTicketRemarksEmail(user: JwtPayload, slug: string) {
    this.assertOwner(user);
    await this.assertClientExists(slug);
    return this.ticketRemarksEmailView(slug);
  }

  /**
   * PUT /v1/gifsy/clients/:slug/ticket-remarks-email {to[], cc[]} (or legacy {email}) — set the To
   * (≤5) and CC (≤10) lists; both empty removes the row → exactly the previous "email the chosen
   * admin" behaviour. Audit-logged with old → new.
   */
  async setTicketRemarksEmail(
    user: JwtPayload,
    slug: string,
    dto: { email?: string | null; to?: string[]; cc?: string[] },
  ) {
    this.assertOwner(user);
    await this.assertClientExists(slug);
    const where = { clientId_settingKey: { clientId: slug, settingKey: TICKET_REMARKS_EMAIL_KEY } };
    const prior = await this.prisma.programSetting.findUnique({ where, select: { settingValue: true } });
    const before = readTicketRemarksRecipients(prior?.settingValue);
    const next = parseTicketRemarksRecipientsInput(dto, before);
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
    if (same(before.to, next.to) && same(before.cc, next.cc)) return this.ticketRemarksEmailView(slug);
    const value = ticketRemarksSettingValue(next);

    await this.prisma.$transaction(async (tx) => {
      if (next.to.length === 0 && next.cc.length === 0) {
        await tx.programSetting.deleteMany({ where: { clientId: slug, settingKey: TICKET_REMARKS_EMAIL_KEY } });
      } else {
        await tx.programSetting.upsert({
          where,
          create: {
            clientId: slug,
            settingKey: TICKET_REMARKS_EMAIL_KEY,
            settingValue: value,
            category: 'support',
            description: "To / CC recipients for 'Ask client admin for remarks' emails",
            updatedById: user.sub,
          },
          update: { settingValue: value, updatedById: user.sub },
        });
      }
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: TICKET_REMARKS_EMAIL_AUDIT,
          entityId: slug,
          actorId: user.sub,
          oldValues: { to: before.to, cc: before.cc },
          newValues: { to: next.to, cc: next.cc },
          metadata: { slug, key: TICKET_REMARKS_EMAIL_KEY },
        },
      });
    });
    return this.ticketRemarksEmailView(slug);
  }

  // ── Credits-upload negative-points deductions switch (per client; owner decision 2026-12-21) ──────────
  // The money switch `creditUploadNegativeDeductions` (UPLOAD-NEGATIVE-DEDUCTIONS-DESIGN.md): ON → a negative
  // POINTS row in a credits upload is deducted from the outlet's wallet (wallets may go below zero, repaid from
  // future earnings); OFF (default) → negative rows are refused. GIFSY_ADMIN ONLY (strict role check, no
  // permission path — a GIFSY_STAFF never reads or writes it). Read/written for the PATH :slug, never the
  // caller's JWT tenant. Strict boolean; every change audit-logged (before → after, actor). The generic
  // PUT /v1/admin/settings refuses this key, so this is the ONLY write path.

  private assertOwnerForDeductions(user: JwtPayload): void {
    if (user.role !== 'GIFSY_ADMIN') {
      throw new ForbiddenException('Only a Gifsy Admin can view or change the credits-upload deductions switch.');
    }
  }

  private async creditDeductionsView(slug: string) {
    // Read the row DIRECTLY (not the fail-closed money-path reader): a DB error must surface as an error on
    // the console, never be shown as a misleading "OFF". Same semantics as the reader: only a stored JSON
    // `true` is ON.
    const [row, last] = await Promise.all([
      this.prisma.programSetting.findUnique({
        where: { clientId_settingKey: { clientId: slug, settingKey: CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY } },
        select: { settingValue: true },
      }),
      this.prisma.auditLog.findFirst({
        where: { entityType: CREDIT_DEDUCTIONS_AUDIT, entityId: slug },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, newValues: true, actor: { select: { name: true } } },
      }),
    ]);
    const lastTo = (last?.newValues as { enabled?: unknown } | null)?.enabled;
    return {
      slug,
      enabled: row?.settingValue === true,
      lastChange: last
        ? { byName: last.actor?.name ?? 'Unknown', at: last.createdAt, enabled: lastTo === true }
        : null,
    };
  }

  /** GET /v1/gifsy/clients/:slug/credit-deductions */
  async getCreditDeductions(user: JwtPayload, slug: string) {
    this.assertOwnerForDeductions(user);
    await this.assertClientExists(slug);
    return this.creditDeductionsView(slug);
  }

  /** PUT /v1/gifsy/clients/:slug/credit-deductions { enabled: boolean } */
  async setCreditDeductions(user: JwtPayload, slug: string, dto: { enabled?: unknown }) {
    this.assertOwnerForDeductions(user);
    // Defence in depth over the DTO: only a real JSON boolean is accepted — never "true"/1/null.
    if (typeof dto?.enabled !== 'boolean') {
      throw new BadRequestException('enabled must be true or false (a JSON boolean). Nothing was changed.');
    }
    const next = dto.enabled;
    await this.assertClientExists(slug);
    const where = { clientId_settingKey: { clientId: slug, settingKey: CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY } };
    const prior = await this.prisma.programSetting.findUnique({ where, select: { settingValue: true } });
    const before = prior?.settingValue === true;
    // Unchanged (and already stored as a clean boolean) → no write, no audit row.
    if (prior && prior.settingValue === next) return this.creditDeductionsView(slug);
    if (!prior && next === false) return this.creditDeductionsView(slug);

    await this.prisma.$transaction(async (tx) => {
      await tx.programSetting.upsert({
        where,
        create: {
          clientId: slug,
          settingKey: CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY,
          settingValue: next,
          category: 'creditsPayouts',
          description: 'Credits upload: deduct negative points from outlet wallets (wallets may go below zero)',
          updatedById: user.sub,
        },
        update: { settingValue: next, updatedById: user.sub },
      });
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: CREDIT_DEDUCTIONS_AUDIT,
          entityId: slug,
          actorId: user.sub,
          oldValues: { enabled: before },
          newValues: { enabled: next },
          metadata: { slug, key: CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY },
        },
      });
    });
    // Bust the typed settings cache so the client's credits-upload screen sees the change at once
    // (the money path itself reads the switch uncached).
    this.tenantSettings.invalidate(slug);
    return this.creditDeductionsView(slug);
  }

  /** Confirm the target tenant exists (404 otherwise) — shared by GET + PUT. */
  private async assertClientExists(slug: string): Promise<void> {
    const client = await this.prisma.client.findUnique({
      where: { id: slug },
      select: { id: true },
    });
    if (!client) throw new NotFoundException(`Client "${slug}" not found.`);
  }

  /**
   * GET /v1/gifsy/clients/:slug/wallet-settings — the target tenant's REAL wallet
   * money settings, read from the same stores the money path enforces:
   *   - conversionRate / minBankTransferAmount / minVoucherFreeAmount ← TenantSettingsService
   *     (program_settings overlaid on typed defaults)
   *   - pointsExpiryDays ← the active default PointExpiryConfig row (AdminCoreService)
   * GIFSY_ADMIN only.
   */
  async getWalletSettings(user: JwtPayload, slug: string) {
    this.assertGifsy(user);
    await this.assertClientExists(slug);

    const settings = await this.tenantSettings.getEffectiveSettings(slug);
    const { pointsExpiryDays } = await this.adminCore.getPointsExpiry(
      this.targetedPayload(user, slug),
    );

    return {
      slug,
      conversionRate: settings.conversionRate,
      pointsExpiryDays,
      minBankTransferAmount: settings.minBankTransferAmount,
      minVoucherFreeAmount: settings.minVoucherFreeAmount,
    };
  }

  /**
   * PUT /v1/gifsy/clients/:slug/wallet-settings — write the target tenant's wallet
   * money settings by DELEGATING to the exact same service methods the tenant
   * Settings panel uses:
   *   - conversionRate / minBankTransferAmount / minVoucherFreeAmount → AdminCoreService.upsertSetting
   *     (program_settings upsert + audit + TenantSettingsService cache-bust)
   *   - pointsExpiryDays → AdminCoreService.setPointsExpiry (PointExpiryConfig default row)
   * No copy of the money logic lives here; the rate-freeze semantics (the money path
   * snapshots conversionRateCenti at order time) are preserved because the real write
   * is used. GIFSY_ADMIN only.
   *
   * Money-path validation (defence-in-depth over the DTO shape check):
   *   - conversionRate must be finite and within [MIN_RATE 0.005, 100000] — a 0/negative
   *     rate is a divide-by-zero in redemption math, and a sub-MIN_RATE rate is silently
   *     dropped by the read layer (a "save" that no-ops). Snapped to the centi grid the
   *     money path enforces so the stored/displayed rate can never drift from the enforced one.
   *   - the ₹ floors must be non-negative (also enforced by the DTO).
   */
  async updateWalletSettings(user: JwtPayload, slug: string, dto: UpdateWalletSettingsDto) {
    this.assertGifsy(user);
    await this.assertClientExists(slug);

    // ── Conversion rate — hard money-path validation ──
    const rate = dto.conversionRate;
    if (
      typeof rate !== 'number' ||
      !Number.isFinite(rate) ||
      rate < TenantSettingsService.MIN_RATE ||
      rate > GifsyService.MAX_CONVERSION_RATE
    ) {
      throw new BadRequestException(
        `Conversion rate must be a number between ${TenantSettingsService.MIN_RATE} and ${GifsyService.MAX_CONVERSION_RATE} (1 = 1 point → ₹1).`,
      );
    }
    // Snap to the centi grid the money path snapshots (Math.round(rate*100)) so the
    // displayed/stored rate is exactly the rate redemptions will freeze — no drift.
    const snappedRate = Math.round(rate * 100) / 100;

    // ── ₹ floors — non-negative finite (belt-and-braces over the DTO @Min(0)) ──
    for (const [label, v] of [
      ['minBankTransferAmount', dto.minBankTransferAmount],
      ['minVoucherFreeAmount', dto.minVoucherFreeAmount],
    ] as const) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        throw new BadRequestException(`${label} must be a non-negative number.`);
      }
    }

    // ── Points expiry — null (never expire) OR a positive integer of days.
    // Service-level guard matching the money fields above; without it, a 0 would
    // slip past as `expiryDays: 0` (instant expiry) if the DTO were ever bypassed.
    const expiry = dto.pointsExpiryDays;
    if (
      expiry !== null &&
      (typeof expiry !== 'number' || !Number.isInteger(expiry) || expiry < 1 || expiry > 36500)
    ) {
      throw new BadRequestException(
        'pointsExpiryDays must be null (never expire) or an integer between 1 and 36500.',
      );
    }

    const targeted = this.targetedPayload(user, slug);

    // Delegate each write to the REAL settings service (same store, audit, cache-bust).
    // No `category` — byte-identical to the tenant Settings panel's saveGifsySettings
    // path (which PUTs { key, value }), so the same key can't be created with divergent
    // metadata depending on which UI wrote first.
    await this.adminCore.upsertSetting(targeted, {
      key: 'conversionRate',
      value: snappedRate,
    });
    await this.adminCore.upsertSetting(targeted, {
      key: 'minBankTransferAmount',
      value: dto.minBankTransferAmount,
    });
    await this.adminCore.upsertSetting(targeted, {
      key: 'minVoucherFreeAmount',
      value: dto.minVoucherFreeAmount,
    });
    // Points expiry via the PointExpiryConfig default-row write (null = never expire).
    await this.adminCore.setPointsExpiry(targeted, {
      pointsExpiryDays: dto.pointsExpiryDays,
    });

    // Return the freshly-read authoritative values (cache was busted by upsertSetting).
    return this.getWalletSettings(user, slug);
  }

  /**
   * Idempotently upserts an `OutletTypeClientConfig` row for every active
   * `OutletType`, applying the DEFAULT_FLAGS for each.  Accepts a Prisma
   * transaction client so it can be called inside a `$transaction`.
   */
  private async provisionOutletTypeConfigs(
    tx: Prisma.TransactionClient,
    clientId: string,
  ): Promise<void> {
    const allTypes = await tx.outletType.findMany({
      where: { isActive: true },
      select: { id: true },
    });

    for (const ot of allTypes) {
      await tx.outletTypeClientConfig.upsert({
        where: { clientId_outletTypeId: { clientId, outletTypeId: ot.id } },
        update: { isEnabled: DEFAULT_FLAGS.isEnabled },
        create: { clientId, outletTypeId: ot.id, ...DEFAULT_FLAGS },
      });
    }
  }

  /**
   * Validate one domain's SHAPE + POLICY (not uniqueness). Throws
   * BadRequestException on a malformed hostname, a non-`.gifsy.in` domain, or a
   * reserved first label. Input is assumed already normalised (lower-cased).
   */
  private validateDomainFormat(domain: string): void {
    if (!HOSTNAME_RE.test(domain)) {
      throw new BadRequestException(`"${domain}" is not a valid hostname.`);
    }
    if (!domain.endsWith(TENANT_DOMAIN_SUFFIX)) {
      throw new BadRequestException(
        `Domain "${domain}" must be a subdomain of ${TENANT_DOMAIN_SUFFIX.slice(1)}.`,
      );
    }
    const firstLabel = domain.split('.')[0];
    if (RESERVED_DOMAIN_LABELS.has(firstLabel)) {
      throw new BadRequestException(
        `"${firstLabel}" is a reserved subdomain and cannot be assigned to a tenant.`,
      );
    }
  }

  /**
   * Validate + reconcile a tenant's custom-domain set inside a transaction.
   *
   * Steps: normalise (lower-case/trim) + dedupe → per-domain format/policy check →
   * GLOBAL cross-tenant uniqueness (case-insensitive; a domain maps to exactly one
   * tenant platform-wide) → reconcile the stored rows to match the input (delete
   * removed, create added, preserving existing rows) → guarantee EXACTLY ONE
   * primary. The unique-index race (two tenants claiming one domain concurrently)
   * surfaces as P2002 → re-wrapped as ConflictException.
   */
  private async validateAndWriteDomains(
    tx: Prisma.TransactionClient,
    clientId: string,
    rawDomains: string[],
  ): Promise<void> {
    // Normalise + dedupe (preserve first-seen order for primary selection).
    const seen = new Set<string>();
    const domains: string[] = [];
    for (const raw of rawDomains) {
      const d = (raw ?? '').trim().toLowerCase();
      if (!d) continue;
      this.validateDomainFormat(d);
      if (!seen.has(d)) {
        seen.add(d);
        domains.push(d);
      }
    }

    // GLOBAL uniqueness: a domain may not belong to a DIFFERENT tenant. Prisma
    // can't express LOWER() in a where, so match case-insensitively.
    for (const d of domains) {
      const clash = await tx.clientDomain.findFirst({
        where: {
          domain: { equals: d, mode: 'insensitive' },
          clientId: { not: clientId },
        },
        select: { id: true },
      });
      if (clash) {
        throw new ConflictException(`Domain ${d} is already assigned to another tenant`);
      }
    }

    // Reconcile: delete removed, create added — keep untouched rows (so isPrimary
    // survives across a PATCH that doesn't reorder).
    const existing = await tx.clientDomain.findMany({ where: { clientId } });
    const existingByDomain = new Map(existing.map((r) => [r.domain.toLowerCase(), r]));
    const target = new Set(domains);

    const toDelete = existing.filter((r) => !target.has(r.domain.toLowerCase()));
    if (toDelete.length) {
      await tx.clientDomain.deleteMany({ where: { id: { in: toDelete.map((r) => r.id) } } });
    }

    for (const d of domains) {
      if (!existingByDomain.has(d)) {
        try {
          await tx.clientDomain.create({ data: { clientId, domain: d, isPrimary: false } });
        } catch (e) {
          if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
            throw new ConflictException(`Domain ${d} is already assigned to another tenant`);
          }
          throw e;
        }
      }
    }

    await this.ensureExactlyOnePrimary(tx, clientId, domains);
  }

  /**
   * Guarantee a client's domain rows have EXACTLY ONE primary. Preference order:
   * an existing primary (if still present) → the canonical `<slug>.gifsy.in` →
   * the first domain in the supplied order → the first row. Everyone else is
   * demoted. No-op for a client with zero domains.
   */
  private async ensureExactlyOnePrimary(
    tx: Prisma.TransactionClient,
    clientId: string,
    orderedDomains: string[],
  ): Promise<void> {
    const rows = await tx.clientDomain.findMany({ where: { clientId } });
    if (rows.length === 0) return;

    const canonical = `${clientId}${TENANT_DOMAIN_SUFFIX}`;
    // First explicitly-supplied domain in input order (skip the canonical, which
    // create/update append). A branded domain, when supplied, should be primary —
    // mirroring the Deoleo backfill where `deoleoloyalty.gifsy.in` is primary.
    const firstBranded = orderedDomains.find((d) => d.toLowerCase() !== canonical);
    const winner =
      rows.find((r) => r.isPrimary) ??
      (firstBranded ? rows.find((r) => r.domain.toLowerCase() === firstBranded) : undefined) ??
      rows.find((r) => r.domain.toLowerCase() === canonical) ??
      rows[0];

    for (const r of rows) {
      const shouldBePrimary = r.id === winner.id;
      if (r.isPrimary !== shouldBePrimary) {
        await tx.clientDomain.update({
          where: { id: r.id },
          data: { isPrimary: shouldBePrimary },
        });
      }
    }
  }

  /**
   * POST /v1/gifsy/clients — create a new tenant Client row and provision its
   * OutletTypeClientConfig rows in a single transaction. GIFSY_ADMIN only.
   * Throws 409 ConflictException if the slug already exists.
   */
  async createClient(user: JwtPayload, dto: CreateClientDto) {
    this.assertGifsy(user);
    assertValidFeatures(dto.features as Record<string, unknown> | undefined);

    // Reserved slugs: `gifsy` is the PLATFORM sentinel — a tenant with that slug would
    // give its CLIENT_ADMIN a `clientId==='gifsy'`, satisfying the platform-context gate
    // that lets a user mint GIFSY_ADMIN operators (privilege escalation); it also
    // collides with the proxy's special-casing of the `gifsy` host. Block it + a few
    // other infrastructure slugs.
    // Reserved slugs are a SUPERSET of the reserved DOMAIN labels: a slug seeds the
    // canonical `<slug>.gifsy.in` domain, so a slug like `status`/`mail`/`uat` (domain-
    // reserved but not slug-reserved) would fail deep inside the create transaction with
    // a confusing 400 rollback. Reject it cleanly up front instead.
    const slugLc = dto.slug.toLowerCase();
    if (RESERVED_CLIENT_SLUGS.has(slugLc) || RESERVED_DOMAIN_LABELS.has(slugLc)) {
      throw new ConflictException(`Slug "${dto.slug}" is reserved and cannot be used.`);
    }

    const existing = await this.prisma.client.findUnique({ where: { id: dto.slug } });
    if (existing) {
      throw new ConflictException(`Client with slug "${dto.slug}" already exists.`);
    }

    // Order-number-code collision guard (root-cause fix for the tenant-code clash):
    // deriveTenantCode strips non-alphanumerics + uppercases the slug to build the
    // per-tenant order-number PREFIX, which is ALSO the advisory-lock key that serialises
    // number minting. Two distinct slugs that normalise to the SAME code (e.g. "deo-leo"
    // and "deoleo" → "DEOLEO") would share a prefix + lock and interleave sequences. The
    // lock is CORRECT keyed on the (unique) code — keying it on the raw slug would instead
    // let two same-code tenants mint DUPLICATE numbers. So enforce code uniqueness HERE,
    // at the one place new slugs are minted, rather than weakening the lock.
    const newCode = deriveTenantCode(dto.slug);
    const allClients = await this.prisma.client.findMany({ select: { id: true } });
    const collision = allClients.find((c) => deriveTenantCode(c.id) === newCode);
    if (collision) {
      throw new ConflictException(
        `This client id conflicts with an existing tenant’s order-number code (${newCode}, already used by "${collision.id}"); choose a different id.`,
      );
    }

    let client;
    try {
      client = await this.prisma.$transaction(async (tx) => {
        const created = await tx.client.create({
          data: {
            id: dto.slug,
            internalName: dto.internalName,
            status: dto.status ?? 'ONBOARDING',
            onboardedAt: new Date(),
            branding: {
              displayName: dto.displayName ?? '',
              primaryColor: dto.primaryColor ?? '#6b7280',
              supportEmail: dto.supportEmail ?? '',
              supportPhone: dto.supportPhone ?? '',
              invoicePrefix: dto.invoicePrefix ?? '',
            } as Prisma.InputJsonValue,
            features: (dto.features ?? {}) as Prisma.InputJsonValue,
            approvalHierarchy: {} as Prisma.InputJsonValue,
            notifications: {} as Prisma.InputJsonValue,
            invoicing: {
              invoicePrefix: dto.invoicePrefix ?? '',
            } as Prisma.InputJsonValue,
            wallet: {} as Prisma.InputJsonValue,
          },
        });

        await this.provisionOutletTypeConfigs(tx, created.id);

        // Always seed the canonical `<slug>.gifsy.in` (deduped against any
        // explicitly-supplied domains) so a new tenant is immediately routable.
        const canonical = `${created.id}${TENANT_DOMAIN_SUFFIX}`;
        await this.validateAndWriteDomains(tx, created.id, [
          ...(dto.domains ?? []),
          canonical,
        ]);

        return created;
      });
    } catch (e) {
      // Race: a concurrent POST with the same slug won the unique (PK) constraint
      // between our pre-check and create. Surface the intended 409, not a raw 500.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(`Client with slug "${dto.slug}" already exists.`);
      }
      throw e;
    }

    // Bust the resolveClient cache so the new tenant's features/status resolve
    // immediately rather than after the 5-min TTL.
    this.tenant.invalidateCache(client.id);
    this.scratchOnly.invalidate(client.id, scratchFlagsOf(client.features).scratchOnly);

    // Audit trail (log-only, best-effort): the tenant's INITIAL features blob as created.
    const initialFeatures = (client.features ?? {}) as Record<string, unknown>;
    try {
      await this.prisma.auditLog.create({
        data: {
          actorId: user.sub,
          action: 'CREATE',
          entityType: 'ClientFeatures',
          entityId: client.id,
          newValues: initialFeatures as Prisma.InputJsonValue,
          metadata: {
            slug: client.id,
            changedKeys: Object.keys(initialFeatures),
            actorRole: user.role,
          } as Prisma.InputJsonValue,
        },
      });
    } catch (err: unknown) {
      this.logger.warn(
        `features audit log write failed for new client ${client.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const branding = (client.branding ?? {}) as Record<string, unknown>;
    const features = (client.features ?? {}) as Record<string, unknown>;
    return {
      id: client.id,
      slug: client.id,
      internalName: client.internalName,
      status: client.status,
      onboardedAt: client.onboardedAt,
      displayName: branding.displayName,
      appName: typeof branding.appName === 'string' ? branding.appName : '', // '' = unset/cleared
      primaryColor: branding.primaryColor,
      logoUrl: toServableBrandingUrl(branding.logoUrl),
      supportEmail: branding.supportEmail,
      supportPhone: branding.supportPhone,
      invoicePrefix: branding.invoicePrefix,
      productBrands: branding.productBrands,
      // Full, coerced console feature set (shared helper — identical to getClientDetail) so the
      // operator console shows the same flags a reload would. A partial projection silently
      // reverts the un-echoed switches (incl. the Hubble money-path flag) until reload.
      features: consoleFeatures(features),
    };
  }

  /**
   * PATCH /v1/gifsy/clients/:slug — edit an existing tenant. GIFSY_ADMIN only.
   * A partial update: only fields present in the DTO are written. Branding and
   * feature fields are MERGED into the existing JSON blobs (never overwritten
   * wholesale — that would wipe logoUrl/faviconUrl/productBrands and unlisted
   * flags). Returns the same projection as createClient/listClients. 404 if the
   * slug has no client row.
   */
  /**
   * "Hide the tier from reps and outlets" (scratch/tier-visibility.ts, audit 2026-12-08): switching it OFF→ON while a
   * campaign's WhatsApp / SMS template still uses the club variable would make those link messages fail at send time.
   * Refused up-front with the campaigns to fix, in plain words. Only that one transition reads anything — every other
   * PATCH (and every other tenant) is a no-op.
   */
  private async assertHideTierTemplatesClean(clientId: string, incoming: Record<string, unknown>, existing: Record<string, unknown>) {
    if (incoming[SCRATCH_HIDE_TIER_FEATURE] !== true || existing[SCRATCH_HIDE_TIER_FEATURE] === true) return;
    const campaigns = await this.prisma.scratchCampaign.findMany({ where: { clientId }, select: { name: true, code: true, settings: true } });
    const bad = campaigns.filter((c) => clubVariableErrors(c.settings, true).length > 0);
    if (bad.length) {
      throw new BadRequestException(
        `"Hide the tier from reps and outlets" was not switched on: these campaigns' message templates use the club (tier) variable — ` +
          `${bad.map((c) => `${c.name} (${c.code})`).join(', ')}. Remove the club variable from their WhatsApp / SMS templates in Scratch setup first.`,
      );
    }
  }

  async updateClient(user: JwtPayload, slug: string, dto: UpdateClientDto) {
    this.assertGifsy(user);

    const existing = await this.prisma.client.findFirst({ where: { id: slug } });
    if (!existing) {
      throw new NotFoundException('Client not found');
    }

    const data: Prisma.ClientUpdateInput = {};

    // Top-level scalar columns — only written when explicitly provided.
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.internalName !== undefined) data.internalName = dto.internalName;

    // Branding: merge only the provided fields over the existing blob so
    // logoUrl/faviconUrl/productBrands and any other keys survive the PATCH.
    const brandingKeys = [
      'displayName',
      'primaryColor',
      'supportEmail',
      'supportPhone',
      'invoicePrefix',
      'logoUrl',
      'wordmarkWhiteUrl',
      'wordmarkColorUrl',
      'faviconUrl',
      'productBrands',
    ] as const;
    // appName (the installed-app / tab / header name) is trimmed; blank clears the key so
    // every app surface falls back to displayName. Validated before any write.
    // null is treated as "clear" (class-validator's @IsOptional lets null through, so it must not reach .trim()).
    const appName = dto.appName === undefined ? undefined : dto.appName === null ? '' : String(dto.appName).trim();
    if (appName !== undefined && appName.length > APP_NAME_MAX_LENGTH) {
      throw new BadRequestException(`App name must be at most ${APP_NAME_MAX_LENGTH} characters.`);
    }
    if (brandingKeys.some((k) => dto[k] !== undefined) || appName !== undefined) {
      const branding = { ...((existing.branding ?? {}) as Record<string, unknown>) };
      for (const k of brandingKeys) {
        if (dto[k] !== undefined) branding[k] = dto[k];
      }
      if (appName !== undefined) {
        if (appName === '') delete branding.appName;
        else branding.appName = appName;
      }
      data.branding = branding as Prisma.InputJsonValue;
    }

    // Features: merge the provided keys over the existing blob (never drop
    // unlisted flags). `features.partnerApp` is a NESTED object (showSchemes/
    // showInvoices/showWallet/showTeam/showLeaderboard), so a shallow spread of a
    // partial `partnerApp` would wipe its sibling flags — deep-merge it explicitly.
    // The merge itself runs INSIDE the update transaction, on the blob re-read under a row lock
    // (see mergeFeaturesLocked below) — so two concurrent PATCHes serialise, neither loses the
    // other's key, and the audit before→after is exactly this PATCH's change. Validate the incoming
    // shape up-front (cheap 400 before any DB work).
    if (dto.features !== undefined) {
      assertValidFeatures(dto.features as Record<string, unknown>, (existing.features ?? {}) as Record<string, unknown>);
      await this.assertHideTierTemplatesClean(slug, dto.features as Record<string, unknown>, (existing.features ?? {}) as Record<string, unknown>);
    }
    const featuresAudit: { before: Record<string, unknown> | null } = { before: null };
    const mergeFeaturesLocked = async (db: Prisma.TransactionClient) => {
      if (dto.features === undefined) return;
      await db.$executeRaw`SELECT 1 FROM "clients" WHERE id = ${slug} FOR UPDATE`;
      const locked = await db.client.findFirst({ where: { id: slug }, select: { features: true } });
      const existingFeatures = (locked?.features ?? {}) as Record<string, unknown>;
      const incoming = dto.features as Record<string, unknown>;
      assertValidFeatures(incoming, existingFeatures);
      const features: Record<string, unknown> = { ...existingFeatures, ...incoming };
      const incomingPartnerApp = incoming.partnerApp;
      if (
        incomingPartnerApp &&
        typeof incomingPartnerApp === 'object' &&
        !Array.isArray(incomingPartnerApp)
      ) {
        features.partnerApp = {
          ...((existingFeatures.partnerApp as Record<string, unknown>) ?? {}),
          ...(incomingPartnerApp as Record<string, unknown>),
        };
      }
      featuresAudit.before = existingFeatures;
      data.features = features as Prisma.InputJsonValue;
    };

    // Notifications: deep-merge the provided keys over the existing blob. The
    // nested `templateIds` is itself deep-merged so unspecified template ids —
    // and any msg91-related keys already on the row — are never dropped. No
    // WhatsApp send path is touched; this is persistence only.
    if (dto.notifications !== undefined) {
      const existingNotif = (existing.notifications ?? {}) as Record<string, unknown>;
      const incoming = dto.notifications as Record<string, unknown>;
      const notifications: Record<string, unknown> = { ...existingNotif, ...incoming };
      const incomingTemplateIds = incoming.templateIds;
      if (
        incomingTemplateIds &&
        typeof incomingTemplateIds === 'object' &&
        !Array.isArray(incomingTemplateIds)
      ) {
        notifications.templateIds = {
          ...((existingNotif.templateIds as Record<string, unknown>) ?? {}),
          ...(incomingTemplateIds as Record<string, unknown>),
        };
      }
      data.notifications = notifications as Prisma.InputJsonValue;
    }

    // Domains reconcile needs a transaction (multi-row delete/create + primary
    // invariant); the scalar/JSON update rides in the same tx so a domain clash
    // rolls the whole PATCH back. Without domains, keep the plain single update.
    const client =
      dto.domains !== undefined || dto.features !== undefined
        ? await this.prisma.$transaction(async (tx) => {
            await mergeFeaturesLocked(tx);
            const updated = await tx.client.update({ where: { id: slug }, data });
            if (dto.domains === undefined) return updated;
            // Always keep the canonical `<slug>.gifsy.in` in the set so a PATCH can
            // never leave a tenant with zero domains (unroutable). Deduped downstream.
            const canonical = `${slug}${TENANT_DOMAIN_SUFFIX}`;
            await this.validateAndWriteDomains(tx, slug, [...dto.domains!, canonical]);
            return updated;
          })
        : await this.prisma.client.update({ where: { id: slug }, data });

    // Bust the resolveClient cache so an edited feature flag / status / branding
    // takes effect immediately rather than after the 5-min TTL.
    this.tenant.invalidateCache(slug);
    this.scratchOnly.invalidate(client.id, scratchFlagsOf(client.features).scratchOnly);

    // Audit trail for feature-flag changes (LOG-ONLY): one AuditLog row per PATCH that actually
    // changed a features key — actor, tenant slug, before→after per changed key. Generic for every
    // feature key (module toggles, behaviour flags such as allowPayoutWithoutPan, partnerApp tabs).
    // Best-effort AFTER the committed update: an audit write failure is logged, never surfaced,
    // so the PATCH behaves exactly as before.
    if (dto.features !== undefined && featuresAudit.before !== null) {
      // before = the blob read under the row lock in the same tx; after = what that tx wrote.
      const changes = diffFeatureKeys(
        featuresAudit.before,
        (client.features ?? {}) as Record<string, unknown>,
      );
      const changedKeys = Object.keys(changes);
      if (changedKeys.length > 0) {
        try {
          await this.prisma.auditLog.create({
            data: {
              actorId: user.sub,
              action: 'UPDATE',
              entityType: 'ClientFeatures',
              entityId: slug,
              oldValues: Object.fromEntries(changedKeys.map((k) => [k, changes[k].before])) as Prisma.InputJsonValue,
              newValues: Object.fromEntries(changedKeys.map((k) => [k, changes[k].after])) as Prisma.InputJsonValue,
              metadata: {
                slug, changedKeys, actorRole: user.role,
                ...requireLocationDefaultNote(featuresAudit.before, changedKeys),
              } as Prisma.InputJsonValue,
            },
          });
        } catch (err: unknown) {
          this.logger.warn(
            `features audit log write failed for ${slug} (${changedKeys.join(', ')}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }

    const branding = (client.branding ?? {}) as Record<string, unknown>;
    const features = (client.features ?? {}) as Record<string, unknown>;
    return {
      id: client.id,
      slug: client.id,
      internalName: client.internalName,
      status: client.status,
      onboardedAt: client.onboardedAt,
      displayName: branding.displayName,
      appName: typeof branding.appName === 'string' ? branding.appName : '', // '' = unset/cleared
      primaryColor: branding.primaryColor,
      logoUrl: toServableBrandingUrl(branding.logoUrl),
      supportEmail: branding.supportEmail,
      supportPhone: branding.supportPhone,
      invoicePrefix: branding.invoicePrefix,
      productBrands: branding.productBrands,
      // Full, coerced console feature set (shared helper — identical to getClientDetail) so the
      // operator console shows the same flags a reload would. A partial projection silently
      // reverts the un-echoed switches (incl. the Hubble money-path flag) until reload.
      features: consoleFeatures(features),
    };
  }

  /**
   * POST /v1/gifsy/clients/:slug/branding-asset — upload a branding image (logo /
   * white wordmark / colour wordmark / favicon) to object storage and persist its
   * URL onto the client's branding blob. GIFSY_ADMIN only.
   *
   * Safety mirrors the KYC document upload (AF-10): null/empty check, 5 MB cap, and
   * a magic-byte sniff — but here the allowlist is IMAGES ONLY, so a PDF (valid for
   * KYC) as well as any SVG/HTML/script masquerade is rejected. Persistence flows
   * through updateClient so the URL rides the existing branding-merge path.
   */
  async uploadBrandingAsset(
    user: JwtPayload,
    slug: string,
    file: Express.Multer.File,
    kind: BrandingAssetKind,
  ): Promise<{ url: string }> {
    this.assertGifsy(user);

    const field = BRANDING_ASSET_FIELDS[kind];
    if (!field) {
      throw new BadRequestException(`Unknown branding asset kind "${kind}".`);
    }

    const existing = await this.prisma.client.findFirst({ where: { id: slug } });
    if (!existing) {
      throw new NotFoundException('Client not found');
    }

    if (!file) throw new BadRequestException('No file uploaded');
    if (!file.buffer?.length) throw new BadRequestException('Empty file');

    const MAX_BYTES = 5 * 1024 * 1024; // 5 MB — a logo/favicon is far smaller
    if (file.size > MAX_BYTES) {
      throw new BadRequestException('File too large (max 5 MB)');
    }

    // Untrusted client mimetype: derive the REAL type from the bytes and require
    // an image (rejects PDF, and any SVG/HTML/script payload labelled image/*).
    // Only the four BROWSER-RENDERABLE types (the public branding route serves exactly
    // these): sniffFileType also recognises TIFF/BMP/HEIC, which no <img> renders.
    const sniffed = sniffFileType(file.buffer);
    if (!sniffed || !BRANDING_ASSET_MIME.has(sniffed.mime)) {
      throw new BadRequestException(
        'Unsupported or corrupt file. Upload a PNG, JPG, WEBP, or GIF image.',
      );
    }

    // Name = the client's base name + the SNIFFED extension (never the client's), so the
    // key always has the clean shape the public route accepts (normaliseBrandingKey).
    const rawName = (file.originalname || kind).trim();
    const dot = rawName.lastIndexOf('.');
    const base = ((dot > 0 ? rawName.slice(0, dot) : rawName) || kind).slice(0, 100);
    const key = this.storage.generateKey(`branding/${slug}`, `${base}.${sniffed.ext}`);
    // Fail loudly BEFORE storing anything the public route would refuse to serve.
    if (!normaliseBrandingKey(key)) {
      throw new BadRequestException('Could not derive a valid storage key for this asset.');
    }
    await this.storage.uploadFile(file.buffer, key, sniffed.mime);
    // The bucket is PRIVATE (a storage.googleapis.com URL 403s), and branding must render
    // pre-login → store the PUBLIC same-origin route URL (`/api/public/branding-assets?key=…`,
    // served on every tenant host via the FE `/api` → `/v1` rewrite).
    const url = brandingAssetRouteUrl(key);

    // Persist through the existing branding-merge update path.
    await this.updateClient(user, slug, { [field]: url } as UpdateClientDto);

    return { url };
  }

  /**
   * GET /v1/gifsy/clients — lists every tenant from the canonical `Client` table
   * (the DB is the source of truth post-split; branding/features are JSON blobs).
   */
  async listClients(user: JwtPayload) {
    this.assertGifsy(user);

    const rows = await this.prisma.client.findMany({ orderBy: { onboardedAt: 'asc' } });
    const clients = rows.map((c) => {
      const branding = (c.branding ?? {}) as Record<string, unknown>;
      const features = (c.features ?? {}) as Record<string, unknown>;
      return {
        id: c.id,
        slug: c.id, // id IS the tenant slug
        internalName: c.internalName,
        status: c.status,
        onboardedAt: c.onboardedAt,
        displayName: branding.displayName,
        primaryColor: branding.primaryColor,
        logoUrl: toServableBrandingUrl(branding.logoUrl),
        supportEmail: branding.supportEmail,
        supportPhone: branding.supportPhone,
        invoicePrefix: branding.invoicePrefix,
        productBrands: branding.productBrands,
        features: {
          visibilityInvoiceModule: features.visibilityInvoiceModule,
          kycApprovalFlow: features.kycApprovalFlow,
          walletModule: features.walletModule,
          salesTeamApp: features.salesTeamApp,
          referralModule: features.referralModule,
          // Scratch cards module (ON iff stored === true) — the scratch portal's client picker lists only these.
          scratchCards: features.scratchCards === true,
        },
      };
    });

    return { clients };
  }

  /**
   * GET /v1/gifsy/my-assumable-clients — the brands the CALLER may switch into (assume), for the
   * operator brand-switcher. RBAC Option-X (P5): the OWNER (un-assumed GIFSY_ADMIN) may assume any
   * ACTIVE/ONBOARDING tenant; a GIFSY_STAFF sees ONLY the ACTIVE/ONBOARDING tenants they hold a
   * grant for (deny-by-default → empty list if none). Callable by any operator for their OWN list
   * (no tenancy:read needed — it never exposes brands the caller can't already assume).
   */
  async myAssumableClients(user: JwtPayload) {
    this.assertGifsy(user);

    let allowed: 'ALL' | Set<string>;
    if (platformWide(user)) {
      allowed = 'ALL'; // un-assumed owner
    } else if (user.role === 'GIFSY_STAFF') {
      allowed = await this.grants.grantedTenantIds(user.sub);
    } else {
      allowed = new Set(); // an already-assumed operator has nothing to switch to from here
    }

    const rows = await this.prisma.client.findMany({
      where: { status: { in: ['ACTIVE', 'ONBOARDING'] } },
      orderBy: { onboardedAt: 'asc' },
      select: { id: true, internalName: true, status: true },
    });
    const filtered = allowed === 'ALL' ? rows : rows.filter((r) => allowed.has(r.id));

    return {
      clients: filtered.map((c) => ({
        id: c.id,
        slug: c.id,
        internalName: c.internalName,
        status: c.status,
      })),
    };
  }

  /**
   * GET /v1/gifsy/overview — operator dashboard aggregates over the canonical
   * `Client` table. Cross-tenant by design (GIFSY oversight mode): every tenant
   * is counted. Returns the status tallies for the stat strip plus a lightweight
   * card row per client (status, brand colour, "modules on" count).
   */
  async getOverview(user: JwtPayload) {
    this.assertGifsy(user);

    const rows = await this.prisma.client.findMany({
      orderBy: { onboardedAt: 'asc' },
    });

    const clients = rows.map((c) => {
      const branding = (c.branding ?? {}) as Record<string, unknown>;
      const features = (c.features ?? {}) as Record<string, unknown>;
      const enabledFeatureCount = MODULE_FEATURE_KEYS.filter(
        (k) => !!features[k],
      ).length;
      return {
        slug: c.id, // id IS the tenant slug
        internalName: c.internalName,
        status: c.status,
        onboardedAt: c.onboardedAt,
        displayName: (branding.displayName as string) ?? c.internalName,
        primaryColor: (branding.primaryColor as string) ?? '#6b7280',
        enabledFeatureCount,
        moduleCount: MODULE_FEATURE_KEYS.length,
      };
    });

    const countBy = (status: string) =>
      rows.filter((c) => c.status === status).length;

    return {
      totalClients: rows.length,
      active: countBy('ACTIVE'),
      onboarding: countBy('ONBOARDING'),
      inactive: countBy('INACTIVE'),
      clients,
    };
  }

  /**
   * GET /v1/gifsy/clients/:slug — full per-client detail for the operator
   * config page. Cross-tenant (addressed by path slug, not the caller's own
   * clientId). The nested config blocks are JSON columns; each is spread over a
   * conservative default so the FE editor always receives a complete shape even
   * for a freshly-onboarded tenant whose blobs are still empty. msg91AuthKey is
   * deliberately never returned (it is not stored on the row).
   */
  async getClientDetail(user: JwtPayload, slug: string) {
    this.assertGifsy(user);

    const c = await this.prisma.client.findUnique({ where: { id: slug } });
    if (!c) {
      throw new NotFoundException(`Client "${slug}" not found.`);
    }

    const branding = (c.branding ?? {}) as Record<string, unknown>;
    const features = (c.features ?? {}) as Record<string, unknown>;
    const approvalHierarchy = (c.approvalHierarchy ?? {}) as Record<
      string,
      unknown
    >;
    const notifications = (c.notifications ?? {}) as Record<string, unknown>;
    const templateIds = (notifications.templateIds ?? {}) as Record<
      string,
      unknown
    >;
    const invoicing = (c.invoicing ?? {}) as Record<string, unknown>;
    const wallet = (c.wallet ?? {}) as Record<string, unknown>;

    // Custom domains ordered primary-first (then alphabetical) so the console
    // edit form can display the set and highlight the routable primary.
    const domainRows = await this.prisma.clientDomain.findMany({
      where: { clientId: slug },
      orderBy: [{ isPrimary: 'desc' }, { domain: 'asc' }],
    });
    const domains = domainRows.map((r) => r.domain);

    return {
      slug: c.id,
      internalName: c.internalName,
      status: c.status,
      onboardedAt: c.onboardedAt,

      domains,

      branding: {
        displayName: (branding.displayName as string) ?? c.internalName,
        appName: typeof branding.appName === 'string' ? branding.appName : '',
        primaryColor: (branding.primaryColor as string) ?? '#6b7280',
        logoUrl: toServableBrandingUrl((branding.logoUrl as string) ?? ''),
        wordmarkWhiteUrl: toServableBrandingUrl((branding.wordmarkWhiteUrl as string) ?? ''),
        wordmarkColorUrl: toServableBrandingUrl((branding.wordmarkColorUrl as string) ?? ''),
        faviconUrl: toServableBrandingUrl((branding.faviconUrl as string) ?? ''),
        supportEmail: (branding.supportEmail as string) ?? '',
        supportPhone: (branding.supportPhone as string) ?? '',
        productBrands: (branding.productBrands as string[]) ?? [],
      },

      features: consoleFeatures(features),

      // partnerClasses is no longer a first-class persisted concept (the column
      // was dropped in S2). If a tenant's features blob still carries a legacy
      // list, pass it through; otherwise surface an empty list so the FE section
      // renders its "none" state rather than crashing.
      partnerClasses: (features.partnerClasses as unknown[]) ?? [],

      approvalHierarchy: {
        levels: (approvalHierarchy.levels as unknown[]) ?? [],
        requireGifsyFinalApproval: !!approvalHierarchy.requireGifsyFinalApproval,
        ...(approvalHierarchy.kycAutoApproveBelowCreditLimit !== undefined
          ? {
              kycAutoApproveBelowCreditLimit:
                approvalHierarchy.kycAutoApproveBelowCreditLimit,
            }
          : {}),
      },

      notifications: {
        whatsappSenderId: (notifications.whatsappSenderId as string) ?? '',
        smsSenderId: (notifications.smsSenderId as string) ?? '',
        templateIds: {
          schemePublished: (templateIds.schemePublished as string) ?? '',
          enrollmentConfirm: (templateIds.enrollmentConfirm as string) ?? '',
          otpVerification: (templateIds.otpVerification as string) ?? '',
          kycApproved: (templateIds.kycApproved as string) ?? '',
          kycRejected: (templateIds.kycRejected as string) ?? '',
          payoutGenerated: (templateIds.payoutGenerated as string) ?? '',
        },
      },

      invoicing: {
        sellerLegalName:
          (invoicing.sellerLegalName as string) ??
          'Tech Gifsy Solutions Limited',
        sellerGstin: (invoicing.sellerGstin as string) ?? '',
        sellerState: (invoicing.sellerState as string) ?? '',
        sellerAddress: (invoicing.sellerAddress as string) ?? '',
        sellerPan: (invoicing.sellerPan as string) ?? '',
        bankName: (invoicing.bankName as string) ?? '',
        bankAccountNumber: (invoicing.bankAccountNumber as string) ?? '',
        bankIfsc: (invoicing.bankIfsc as string) ?? '',
        bankBranch: (invoicing.bankBranch as string) ?? '',
        invoicePrefix: (invoicing.invoicePrefix as string) ?? '',
        sacCode: (invoicing.sacCode as string) ?? '',
      },

      wallet: {
        defaultHoldingPeriodDays:
          (wallet.defaultHoldingPeriodDays as number) ?? 0,
        pointsExpiryDays: (wallet.pointsExpiryDays as number | null) ?? null,
        minRedemptionAmount: (wallet.minRedemptionAmount as number) ?? 0,
        redemptionModes: (wallet.redemptionModes as string[]) ?? [],
        pointsToRupeeRatio: (wallet.pointsToRupeeRatio as number) ?? 1,
      },
    };
  }

  /**
   * GET /v1/gifsy/clients/:slug/outlet-type-configs — all outlet-type configs
   * for the given client slug. Missing rows fall back to all-default values.
   */
  async getOutletTypeConfigs(user: JwtPayload, slug: string) {
    this.assertGifsy(user);

    const [types, rows] = await Promise.all([
      this.prisma.outletType.findMany({
        where: { isActive: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.outletTypeClientConfig.findMany({ where: { clientId: slug } }),
    ]);

    const rowMap = new Map(rows.map((r) => [r.outletTypeId, r]));

    return types.map((type) => {
      const row = rowMap.get(type.id);
      return {
        clientId: slug,
        outletTypeCode: type.code,
        outletTypeName: type.name,
        isEnabled: row?.isEnabled ?? DEFAULT_FLAGS.isEnabled,
        displayName: row?.displayName ?? DEFAULT_FLAGS.displayName,
        loyaltyEnabled: row?.loyaltyEnabled ?? DEFAULT_FLAGS.loyaltyEnabled,
        schemesEnabled: row?.schemesEnabled ?? DEFAULT_FLAGS.schemesEnabled,
        visibilityEnabled:
          row?.visibilityEnabled ?? DEFAULT_FLAGS.visibilityEnabled,
        payoutsEnabled: row?.payoutsEnabled ?? DEFAULT_FLAGS.payoutsEnabled,
        leaderboardEnabled:
          row?.leaderboardEnabled ?? DEFAULT_FLAGS.leaderboardEnabled,
        targetsEnabled: row?.targetsEnabled ?? DEFAULT_FLAGS.targetsEnabled,
        kycRequired: row?.kycRequired ?? DEFAULT_FLAGS.kycRequired,
        salesAssistedRedeemEnabled: effectiveSalesRedeem(row?.salesAssistedRedeemEnabled, type.code),
      };
    });
  }

  /**
   * PUT /v1/gifsy/clients/:slug/outlet-type-configs/:code — upsert the config
   * for one outlet type (by stable code). Only fields explicitly present in the
   * body are written; omitted flags keep their existing value (or the all-true
   * default on create).
   */
  async updateOutletTypeConfig(
    user: JwtPayload,
    slug: string,
    code: string,
    body: UpdateOutletTypeConfigDto,
  ) {
    this.assertGifsy(user);

    const outletType = await this.prisma.outletType.findFirst({
      where: { code, isActive: true },
    });

    if (!outletType) {
      throw new NotFoundException(`Outlet type "${code}" not found.`);
    }

    const createData: Record<string, unknown> = { ...DEFAULT_FLAGS };
    const updateData: Record<string, unknown> = {};

    for (const field of CONFIG_FIELDS) {
      const value = body[field];
      // Mirror the source's `field in body` check: only write supplied fields.
      if (value !== undefined) {
        createData[field] = value;
        updateData[field] = value;
      }
    }

    const row = await this.prisma.outletTypeClientConfig.upsert({
      where: {
        clientId_outletTypeId: {
          clientId: slug,
          outletTypeId: outletType.id,
        },
      },
      create: { clientId: slug, outletTypeId: outletType.id, ...createData },
      update: updateData,
    });

    return {
      clientId: row.clientId,
      outletTypeCode: outletType.code,
      outletTypeName: outletType.name,
      isEnabled: row.isEnabled,
      displayName: row.displayName,
      loyaltyEnabled: row.loyaltyEnabled,
      schemesEnabled: row.schemesEnabled,
      visibilityEnabled: row.visibilityEnabled,
      payoutsEnabled: row.payoutsEnabled,
      leaderboardEnabled: row.leaderboardEnabled,
      targetsEnabled: row.targetsEnabled,
      kycRequired: row.kycRequired,
      salesAssistedRedeemEnabled: effectiveSalesRedeem(row.salesAssistedRedeemEnabled, outletType.code),
    };
  }
}
