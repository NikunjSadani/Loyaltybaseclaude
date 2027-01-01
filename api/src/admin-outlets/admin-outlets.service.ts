import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { KycStatus, OutletKycIntent, OutletPaymentType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SalesNotificationsService } from '../notifications/sales-notifications.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { isReKycPending, isKycInFlight } from '../common/kyc-rekyc.helper';
import { parseOutletPaymentType } from '../common/payment-type.helper';
import { istDateKey } from '../common/ist-date';
import { rungDisplayLabel } from '../common/hierarchy-labels';
import { isSideLevel } from '../sales/zonal';
import {
  acquireIdentityLocks,
  checkGroupUniqueness,
  childSharesDetailWithGroup,
  isLockConflictError,
  resolveUniquenessPolicy,
  type PartnerIdentityDetails,
  type UniquenessPolicy,
} from '../common/partner-group.helper';
import {
  BulkDeleteOutletsDto,
  ListOutletsQueryDto,
  OutletCodesDto,
  OutletUploadRowDto,
  OutletKycFilter,
  ReKycFlagDto,
  ReKycFlagRowDto,
  UpdateOutletDto,
  UpsertOutletsDto,
} from './dto/admin-outlets.dto';

/** Outlets read per keyset chunk by listIds (memory-safety 2026-11-13). */
export const LIST_IDS_CHUNK = 2000;

/**
 * Derive the display KYC status for a single outlet from its reKycFlags / kycIntent /
 * partner + the latest KycSubmission status for that partner. SINGLE source of truth
 * for the derivation, shared by list() (paginated page) and listIds() (unpaginated
 * validation projection) so both agree with buildKycStatusWhere.
 *
 * Priority:
 *   1. non-empty reKycFlags AND latest submission NOT in-flight ⇒ RE_KYC_REQUIRED
 *   2. kycIntent NOT_INTERESTED ⇒ NOT_STARTED      (outlet declined)
 *   3. no partner               ⇒ NOT_STARTED
 *   4. latest submission status ⇒ mapped bucket
 *   5. no submission            ⇒ NOT_STARTED
 *
 * reKycFlags stay set from the admin request until Gifsy approval clears them, so a
 * just-resubmitted re-KYC still carries flags WHILE its new submission is under review.
 * Priority 1 therefore yields to an in-flight latest submission — the under-review status
 * shows through, not RE_KYC_REQUIRED. (The approver highlight reads the flags directly,
 * so it still shows what was flagged during review.)
 */
export function deriveKycStatus(
  reKycFlags: unknown,
  kycIntent: OutletKycIntent | null,
  partnerId: string | null,
  latestStatusByPartnerId: Map<string, KycStatus>,
): string {
  const latestForReKyc = partnerId ? latestStatusByPartnerId.get(partnerId) : undefined;
  if (isReKycPending(reKycFlags) && !isKycInFlight(latestForReKyc)) {
    return 'RE_KYC_REQUIRED';
  }
  // Admin-PARKED outlet — its own distinct display bucket (NOT folded into NOT_STARTED), so
  // the admin can see + un-park it. Checked BEFORE NOT_INTERESTED (PARKED is a separate state).
  if (kycIntent === OutletKycIntent.PARKED) {
    return 'PARKED';
  }
  if (kycIntent === OutletKycIntent.NOT_INTERESTED) {
    return 'NOT_STARTED';
  }
  if (!partnerId) {
    return 'NOT_STARTED';
  }
  const latest = latestStatusByPartnerId.get(partnerId);
  if (!latest) {
    return 'NOT_STARTED';
  }
  switch (latest) {
    case KycStatus.APPROVED:
      return 'APPROVED';
    case KycStatus.REJECTED:
      return 'REJECTED';
    case KycStatus.SUBMITTED:
      return 'SUBMITTED';
    case KycStatus.RE_KYC_REQUIRED:
      return 'RE_KYC_REQUIRED';
    case KycStatus.UNDER_REVIEW:
    case KycStatus.PENDING_PENNY_DROP:
    case KycStatus.PENDING_AGREEMENT:
    case KycStatus.PENDING_SO_APPROVAL:
    case KycStatus.PENDING_ASM_APPROVAL:
    case KycStatus.PENDING_RSM_APPROVAL:
    case KycStatus.PENDING_GIFSY:
    case KycStatus.RE_UPLOAD_REQUIRED:
    case KycStatus.RESUBMISSION_REQUIRED:
    case KycStatus.DRAFT:
      return 'IN_PROGRESS';
    case KycStatus.SUSPENDED:
    case KycStatus.NOT_INTERESTED:
      return 'NOT_STARTED';
    default:
      return 'NOT_STARTED';
  }
}

// The raw KycStatus values that each DERIVED display bucket maps to (mirrors the
// switch in deriveKycStatus). RE_KYC_REQUIRED / NOT_STARTED are handled specially
// (they also depend on reKycFlags / kycIntent / the absence of a submission), so
// only the "latest submission is exactly one of these" buckets live here.
const KYC_STATUS_BY_BUCKET: Record<OutletKycFilter, KycStatus[]> = {
  APPROVED: [KycStatus.APPROVED],
  REJECTED: [KycStatus.REJECTED],
  SUBMITTED: [KycStatus.SUBMITTED],
  IN_PROGRESS: [
    KycStatus.UNDER_REVIEW,
    KycStatus.PENDING_PENNY_DROP,
    KycStatus.PENDING_AGREEMENT,
    KycStatus.PENDING_SO_APPROVAL,
    KycStatus.PENDING_ASM_APPROVAL,
    KycStatus.PENDING_RSM_APPROVAL,
    KycStatus.PENDING_GIFSY,
    KycStatus.RE_UPLOAD_REQUIRED,
    KycStatus.RESUBMISSION_REQUIRED,
    KycStatus.DRAFT,
  ],
  // These are derived (not a direct submission-status match) — never read from
  // this table directly; buildKycStatusWhere handles them via partnerId sets / kycIntent.
  RE_KYC_REQUIRED: [KycStatus.RE_KYC_REQUIRED],
  NOT_STARTED: [],
  // PARKED is a pure kycIntent match (no submission involvement) — handled directly.
  PARKED: [],
};

// ─────────────────────────────────────────────────────────────────────────────
// Ported pure logic — outlet-persist.ts + the Re-KYC helpers of outlet-upload.ts.
// Kept local (no Prisma, no I/O) so the mapping stays unit-testable, exactly as in
// the platform libs. partnerId is left NULL (owner attached at KYC); addressLine1/
// pincode are KYC-captured. New outlets are created PENDING (isActive = false).
// ─────────────────────────────────────────────────────────────────────────────

/** The Outlet column data common to create + update (excludes identity + isActive). */
interface OutletWriteData {
  outletTypeId: string;
  name: string;
  city: string;
  state: string;
  distributorCode: string | null;
  distributorName: string | null;
  beat: string | null;
  metro: string | null;
  zone: string | null;
  programName: string | null;
  programCategory: string | null;
  // Outlet master geo (Bajaj-only via outletMasterGeo). `undefined` = cell blank/absent OR tenant not
  // geo-enabled → Prisma omits the field → never overwrites existing coords. A number = set/overwrite.
  latitude?: number;
  longitude?: number;
}

/** "" → null so blank cells don't overwrite with empty strings. */
function nullIfBlank(v: string | undefined): string | null {
  const t = (v ?? '').trim();
  return t === '' ? null : t;
}

/** Parse an optional lat/long cell → number (set) or undefined (blank → no-op). Assumes the caller
 *  already range-validated a non-blank value, so a stray non-finite value falls back to undefined. */
function parseGeoCell(v: string | undefined): number | undefined {
  const t = (v ?? '').trim();
  if (t === '') return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * The tenant-uniqueness policy applied when the tenant settings blob carries none — today's
 * behaviour (GST + phone enforced; PAN is always on inside the helper; bank/UPI off). Shared by
 * the upload's add-to-parent check and the dedicated un-group action so the two never diverge.
 */

/** Map a validated upload row + resolved OutletType id to the Outlet column data.
 *  `geoEnabled` gates the Bajaj-only lat/long columns (clients.features.outletMasterGeo): when true a
 *  non-blank cell sets the coord and a blank cell → undefined → Prisma omits it (never wipes); when
 *  false the geo fields are OMITTED entirely, so non-geo tenants (Deoleo et al.) are byte-identical. */
function mapRowToOutletData(
  row: OutletUploadRowDto,
  outletTypeId: string,
  geoEnabled: boolean,
): OutletWriteData {
  return {
    outletTypeId,
    name: (row.outletName ?? '').trim(),
    city: (row.city ?? '').trim(),
    state: (row.state ?? '').trim(),
    distributorCode: nullIfBlank(row.distributorId),
    distributorName: nullIfBlank(row.distributorName),
    beat: nullIfBlank(row.beat),
    metro: nullIfBlank(row.metro),
    zone: nullIfBlank(row.zone),
    programName: nullIfBlank(row.programName),
    programCategory: nullIfBlank(row.programCategory),
    ...(geoEnabled
      ? { latitude: parseGeoCell(row.latitude), longitude: parseGeoCell(row.longitude) }
      : {}),
  };
}

/** create payload for a new Outlet — partnerId omitted (NULL); created PENDING.
 *  A CREATE always persists a payout mandate — a blank cell defaults to ANY (free choice;
 *  the tenant UPI gate still forces bank when upiEnabled=false).
 *  parentId (owner-group link) is written only when a Parent ID resolved to a parent. */
function buildOutletCreate(
  clientId: string,
  outletCode: string,
  data: OutletWriteData,
  requiredPaymentType: OutletPaymentType,
  parentId?: string | null,
): Prisma.OutletUncheckedCreateInput {
  return {
    clientId,
    outletCode,
    isActive: false,
    requiredPaymentType,
    ...(parentId ? { parentId } : {}),
    ...data,
  };
}

/** update payload for an existing Outlet — identity + isActive left untouched. The payout
 *  mandate is overwritten ONLY when the column was present/non-blank (null = leave as-is),
 *  so a blank cell never wipes an outlet's existing requiredPaymentType.
 *  parentIdChange: `undefined` = leave grouping unchanged; a string = link to that parent;
 *  `null` = un-map (un-group) — only reached after the un-group guard passed. */
function buildOutletUpdate(
  data: Partial<OutletWriteData>,
  requiredPaymentType: OutletPaymentType | null,
  parentIdChange?: string | null,
): Prisma.OutletUncheckedUpdateInput {
  return {
    ...data,
    ...(requiredPaymentType !== null ? { requiredPaymentType } : {}),
    ...(parentIdChange !== undefined ? { parentId: parentIdChange } : {}),
  };
}

/** The 20 Re-KYC field flags persisted onto Outlet.reKycFlags (+ remarks). */
interface ReKycFlags {
  outletName: boolean;
  ownerName: boolean;
  mobileNumber: boolean;
  gstNumber: boolean;
  panNumber: boolean;
  streetAddress: boolean;
  city: boolean;
  pincode: boolean;
  state: boolean;
  bankName: boolean;
  accountHolderName: boolean;
  accountNumber: boolean;
  ifscCode: boolean;
  upiId: boolean;
  gstCertificate: boolean;
  ownerPhoto: boolean;
  addressProof: boolean;
  storeBoardPhoto: boolean;
  cancelledCheque: boolean;
  selfDeclaration: boolean;
  remarks: string;
}

/** The flag property names on a ReKycFlagRow (also the persisted-flag keys). */
const REKYC_FLAG_PROPS: (keyof Omit<ReKycFlags, 'remarks'>)[] = [
  'outletName',
  'ownerName',
  'mobileNumber',
  'gstNumber',
  'panNumber',
  'streetAddress',
  'city',
  'pincode',
  'state',
  'bankName',
  'accountHolderName',
  'accountNumber',
  'ifscCode',
  'upiId',
  'gstCertificate',
  'ownerPhoto',
  'addressProof',
  'storeBoardPhoto',
  'cancelledCheque',
  'selfDeclaration',
];

/** "Yes" / "YES" / "yes" → true. Everything else → false. */
function isYes(val: string | undefined): boolean {
  return (val ?? '').trim().toLowerCase() === 'yes';
}

/** The flags the single "Payment details (Bank or UPI)" column sets. */
const PAYMENT_DETAILS_FLAG_PROPS: (keyof Omit<ReKycFlags, 'remarks'>)[] = [
  'bankName',
  'accountHolderName',
  'accountNumber',
  'ifscCode',
  'upiId',
];

/** Build the persisted ReKycFlags object from a parsed Re-KYC flag row. */
function buildReKycFlags(row: ReKycFlagRowDto): ReKycFlags {
  const flags = { remarks: row.remarks ?? '' } as ReKycFlags;
  const rowAsRecord = row as unknown as Record<string, string>;
  for (const flagProp of REKYC_FLAG_PROPS) {
    flags[flagProp] = isYes(rowAsRecord[flagProp]);
  }
  // Single "Payment details (Bank or UPI)" column (owner 2027-01-01): "Yes" opens the whole payment group — the five
  // payout TEXT flags (the cheque slot then opens through the group; the cheque flag itself is left as sent, so a cheque
  // on file is kept unless the bank account changes). OR'd with the old per-field columns. Flags still REPLACE.
  if (isYes(row.paymentDetails)) {
    for (const k of PAYMENT_DETAILS_FLAG_PROPS) flags[k] = true;
  }
  return flags;
}

/** True when no field is flagged for re-capture (all-false / blank row). */
function isReKycFlagsEmpty(flags: ReKycFlags): boolean {
  return REKYC_FLAG_PROPS.every((flagProp) => flags[flagProp] === false);
}

/** One per-row outcome of the outlet-master upsert (mirrors the source report shape). */
export interface UpsertRowResult {
  rowNum: number;
  outletId: string;
  status: 'OK' | 'ERROR';
  action: 'CREATE' | 'UPDATE' | 'REACTIVATE';
  errors: string[];
}

/** One per-row outcome of the re-KYC flag upsert. */
export interface ReKycRowResult {
  rowNum: number;
  outletId: string;
  status: 'OK' | 'ERROR';
  action: 'FLAGGED' | 'CLEARED';
  errors: string[];
}

/**
 * Thrown INSIDE the per-row upsert transaction when the add-to-parent group-uniqueness check
 * (run under the advisory lock) fails, so the failed check aborts the row's transaction rather
 * than committing a bad link. Caught by upsert() and turned into a per-row ERROR result — it
 * never escapes the batch. A plain marker class so `instanceof` can distinguish it from a real
 * DB error (which must still surface).
 */
class RowGroupingError extends Error {}

/**
 * The Prisma select for one outlet row in the admin list / single-detail projection.
 * Extracted so list() and the single-record updateOne() return the IDENTICAL shape via the
 * shared mapOutletListRow — the two can never drift. `satisfies` keeps the literal field
 * types so OutletListRow (below) can be derived from it.
 */
const OUTLET_LIST_SELECT = {
  outletCode: true,
  name: true,
  outletTypeId: true,
  // The human-readable type CODE (e.g. "SSS") — the FE list + edit dropdown key on the
  // code, NOT the OutletType cuid. Returning the cuid showed a raw id in the UI.
  outletType: { select: { code: true } },
  city: true,
  state: true,
  isActive: true,
  createdAt: true,
  distributorCode: true,
  distributorName: true,
  beat: true,
  metro: true,
  zone: true,
  programName: true,
  programCategory: true,
  // Fields needed for real KYC-status derivation
  partnerId: true,
  reKycFlags: true,
  kycIntent: true,
  // Owner-group link (the admin grouping UI): the raw parent FK + the parent's
  // partnerCode/businessName (via the OutletParent relation, flattened below).
  parentId: true,
  parent: { select: { partnerCode: true, businessName: true } },
  salesAssignments: {
    where: { unassignedAt: null },
    take: 1,
    orderBy: { assignedAt: 'desc' },
    select: {
      salesUser: {
        select: { employeeCode: true, user: { select: { name: true } } },
      },
    },
  },
} satisfies Prisma.OutletSelect;

/** The row shape returned by a findMany/findFirst using OUTLET_LIST_SELECT. */
type OutletListRow = Prisma.OutletGetPayload<{ select: typeof OUTLET_LIST_SELECT }>;

/**
 * Map one selected outlet row to the admin list/detail response shape. SINGLE source of
 * truth for the projection so list() (paginated page) and updateOne() (single record) always
 * agree. `latestStatusByPartnerId` carries the batched latest-submission lookup used by
 * deriveKycStatus.
 */
function mapOutletListRow(
  o: OutletListRow,
  latestStatusByPartnerId: Map<string, KycStatus>,
  /**
   * Per-tenant outlet-type DISPLAY labels, keyed by OutletType id. Carries ONLY the types the
   * tenant gave a non-blank `OutletTypeClientConfig.displayName`. The displayed type label is
   * `displayName ?? code` — so a tenant without a displayName (e.g. Deoleo) falls back to the
   * CODE and is byte-identical to before. Defaults to an empty map so any caller that omits it
   * keeps the pre-feature code-only behaviour.
   */
  typeLabelById: Map<string, string> = new Map(),
) {
  const xsr = o.salesAssignments[0]?.salesUser;
  const typeLabel = (o.outletTypeId ? typeLabelById.get(o.outletTypeId) : undefined) ?? o.outletType?.code ?? '';
  return {
    outletId: o.outletCode,
    outletName: o.name,
    outletType: typeLabel,
    programName: o.programName ?? '',
    programCategory: o.programCategory ?? '',
    beat: o.beat ?? '',
    distributorId: o.distributorCode ?? '',
    distributorName: o.distributorName ?? '',
    zone: o.zone ?? '',
    city: o.city,
    state: o.state,
    metro: !!(o.metro && o.metro.trim()),
    xsrId: xsr?.employeeCode ?? '',
    xsrName: xsr?.user?.name ?? '',
    kycStatus: deriveKycStatus(o.reKycFlags, o.kycIntent, o.partnerId, latestStatusByPartnerId),
    isActive: o.isActive,
    addedDate: istDateKey(o.createdAt),
    // Owner-group grouping fields (null when the outlet is ungrouped).
    parentId: o.parentId ?? null,
    parentCode: o.parent?.partnerCode ?? null,
    parentBusinessName: o.parent?.businessName ?? null,
  };
}

/**
 * Admin · Outlets — ported from platform/src/app/api/admin/outlets/* onto /v1.
 * Tenant-scoped by the outlet's OWN clientId (from the session-bound JWT): outlets
 * uploaded via the master file have no partner until KYC, so every query filters on
 * Outlet.clientId directly (never a partner→user join). Admin-only is enforced by
 * @Roles on the controller; tenant scope is re-checked here. The controller is a
 * thin HTTP adapter — business logic + the ported upsert/flag mapping live here.
 */
@Injectable()
export class AdminOutletsService {
  private readonly logger = new Logger(AdminOutletsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly salesNotifications: SalesNotificationsService,
    private readonly tenantSettings: TenantSettingsService,
  ) {}

  /**
   * Translate a DERIVED KYC display bucket into a Prisma OutletWhereInput that,
   * combined with the tenant scope, selects exactly the outlets that
   * deriveKycStatus would classify into that bucket. This keeps server-side
   * pagination correct — filtering only the current page would silently drop
   * matches on other pages.
   *
   * The derivation priority (see deriveKycStatus) is honoured:
   *   1. non-empty reKycFlags  ⇒ RE_KYC_REQUIRED   (wins over everything)
   *   2. kycIntent NOT_INTERESTED ⇒ NOT_STARTED
   *   3. partnerId null           ⇒ NOT_STARTED
   *   4. latest submission status ⇒ mapped bucket
   *   5. no submission            ⇒ NOT_STARTED
   *
   * reKycFlags is a JSON column; we can express "has a non-empty object" only
   * approximately in Prisma, so the reKycFlags-driven RE_KYC_REQUIRED members
   * are resolved from a pre-computed id set (`reKycOutletIds`) instead. The
   * latest-status-per-partner buckets are resolved from `latestStatusByPartnerId`.
   */
  private buildKycStatusWhere(
    bucket: OutletKycFilter,
    latestStatusByPartnerId: Map<string, KycStatus>,
    reKycOutletIds: string[],
  ): Prisma.OutletWhereInput {
    // Null-safe "kycIntent is not NOT_INTERESTED" — priority 2 in deriveKycStatus makes a
    // NOT_INTERESTED outlet always NOT_STARTED, ahead of any latest-submission bucket. The
    // submission-driven branches AND this in so those outlets aren't mis-bucketed. Using
    // `{ not: NOT_INTERESTED }` alone would DROP NULL-kycIntent rows (Prisma NULL semantics),
    // so we OR in the null case.
    const NOT_NOT_INTERESTED: Prisma.OutletWhereInput = {
      OR: [
        { kycIntent: null },
        { kycIntent: { not: OutletKycIntent.NOT_INTERESTED } },
      ],
    };

    // Null-safe "kycIntent is not PARKED". A PARKED outlet has its own display bucket
    // (deriveKycStatus returns 'PARKED', ahead of every submission bucket), so it must be
    // EXCLUDED from NOT_STARTED (a pending PARKED outlet is partnerId:null, which would
    // otherwise match NOT_STARTED's `{ partnerId: null }` branch). `{ not: PARKED }` alone
    // drops NULL-kycIntent rows (Prisma NULL semantics), so OR-in the null case.
    const NOT_PARKED: Prisma.OutletWhereInput = {
      OR: [
        { kycIntent: null },
        { kycIntent: { not: OutletKycIntent.PARKED } },
      ],
    };

    // PARKED bucket = a pure kycIntent match (no partner/submission involvement).
    if (bucket === 'PARKED') {
      return { kycIntent: OutletKycIntent.PARKED };
    }

    // Partner ids whose LATEST submission maps to the requested bucket.
    const wantedStatuses = new Set(KYC_STATUS_BY_BUCKET[bucket]);
    const partnerIdsInBucket: string[] = [];
    for (const [partnerId, status] of latestStatusByPartnerId) {
      if (wantedStatuses.has(status)) partnerIdsInBucket.push(partnerId);
    }

    if (bucket === 'RE_KYC_REQUIRED') {
      // A member iff: reKycFlags non-empty (id set) OR latest submission is
      // RE_KYC_REQUIRED. (An outlet with re-KYC flags is caught by the id set
      // regardless of partner/submission state.)
      const or: Prisma.OutletWhereInput[] = [];
      if (reKycOutletIds.length > 0) or.push({ id: { in: reKycOutletIds } });
      if (partnerIdsInBucket.length > 0) {
        // Latest-submission RE_KYC_REQUIRED only counts when reKycFlags is NOT
        // set (priority 1 already covered those). Exclude the flagged ids so a
        // flagged outlet isn't double-required — harmless for membership, but
        // keeps the semantics clean. Also exclude NOT_INTERESTED outlets:
        // deriveKycStatus priority 2 (kycIntent NOT_INTERESTED ⇒ NOT_STARTED)
        // wins over a latest-submission bucket (priority 4). Null-safe so a NULL
        // kycIntent is still included ({not} would drop NULLs).
        or.push({
          partnerId: { in: partnerIdsInBucket },
          id: { notIn: reKycOutletIds },
          AND: [NOT_NOT_INTERESTED],
        });
      }
      // No members at all → an impossible predicate (id: null won't match).
      return or.length > 0 ? { OR: or } : { id: { in: [] } };
    }

    if (bucket === 'NOT_STARTED') {
      // NOT_STARTED = NOT any other bucket. Concretely, an outlet is NOT_STARTED
      // when it is NOT re-KYC-flagged AND (kycIntent NOT_INTERESTED OR no partner
      // OR the partner has no submission OR the latest maps to NOT_STARTED —
      // SUSPENDED / NOT_INTERESTED). Everything with a partner whose latest maps
      // to another bucket is excluded.
      const partnerIdsNotStarted: string[] = [];
      for (const [partnerId, status] of latestStatusByPartnerId) {
        if (status === KycStatus.SUSPENDED || status === KycStatus.NOT_INTERESTED) {
          partnerIdsNotStarted.push(partnerId);
        }
      }
      // Partner ids that have ANY submission mapping to a NON-NOT_STARTED bucket.
      const partnerIdsElsewhere: string[] = [];
      for (const [partnerId, status] of latestStatusByPartnerId) {
        if (status !== KycStatus.SUSPENDED && status !== KycStatus.NOT_INTERESTED) {
          partnerIdsElsewhere.push(partnerId);
        }
      }
      return {
        // Never re-KYC-flagged (those are RE_KYC_REQUIRED by priority 1).
        id: { notIn: reKycOutletIds },
        // Never PARKED — a PARKED outlet has its own bucket (else its partnerId:null would
        // match the `{ partnerId: null }` branch below and leak into NOT_STARTED).
        AND: [NOT_PARKED],
        OR: [
          { kycIntent: OutletKycIntent.NOT_INTERESTED },
          { partnerId: null },
          { partnerId: { in: partnerIdsNotStarted } },
          // Has a partner, but NOT one whose latest maps elsewhere ⇒ no submission.
          { partnerId: { notIn: partnerIdsElsewhere } },
        ],
      };
    }

    // APPROVED / REJECTED / SUBMITTED / IN_PROGRESS: latest submission maps to the
    // bucket AND the outlet is not re-KYC-flagged (priority 1 pulls flagged ones out)
    // AND the outlet isn't NOT_INTERESTED (priority 2 makes those NOT_STARTED, ahead of
    // the submission bucket — else a Not-Interested outlet whose partner still has an
    // APPROVED/REJECTED submission would show under the wrong tab + double-count).
    if (partnerIdsInBucket.length === 0) return { id: { in: [] } };
    return {
      partnerId: { in: partnerIdsInBucket },
      id: { notIn: reKycOutletIds },
      AND: [NOT_NOT_INTERESTED],
    };
  }

  /**
   * GET /v1/admin/outlets — tenant-scoped, server-paginated + server-filtered
   * outlet list with the active XSR and real KYC status.
   *
   * `search` spans outlet code / name / ISR name / beat / city (the same fields
   * the FE filtered client-side); `kycStatus` filters on the DERIVED display
   * bucket. Envelope mirrors channel-partners:
   *   { outlets, pagination: { page, limit, total, pages }, outletTypes }
   */
  async list(user: JwtPayload, q: ListOutletsQueryDto = {}) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 50;
    const skip = (page - 1) * limit;

    // ── Base tenant scope (unchanged: the outlet's OWN clientId, never a partner join). ──
    const baseWhere: Prisma.OutletWhereInput = { deletedAt: null, clientId: user.clientId };

    // ── Owner-group filter — narrow to one parent's group (the admin grouping UI's drill-in). ──
    // `parentId` is the parent ChannelPartner's CUID (exact match, not the partnerCode). Absent =
    // unchanged behaviour. Combined into baseWhere so it applies to both the search and the kycStatus
    // paths (kycStatus wraps AND[baseWhere, bucket]).
    if (q.parentId && q.parentId.trim()) {
      baseWhere.parentId = q.parentId.trim();
    }

    // ── Text search across the same fields the FE searched (case-insensitive). ──
    // ISR name lives on the active SalesUserAssignment → salesUser → user.name;
    // it is expressed as a relation filter so search still spans it server-side.
    if (q.search && q.search.trim()) {
      const s = q.search.trim();
      baseWhere.OR = [
        { outletCode: { contains: s, mode: 'insensitive' } },
        { name: { contains: s, mode: 'insensitive' } },
        { beat: { contains: s, mode: 'insensitive' } },
        { city: { contains: s, mode: 'insensitive' } },
        {
          salesAssignments: {
            some: {
              unassignedAt: null,
              salesUser: { user: { name: { contains: s, mode: 'insensitive' } } },
            },
          },
        },
      ];
    }

    // ── KYC display-status filter (derived) ──────────────────────────────────
    // The bucket predicate depends on per-partner latest submission status and on
    // which outlets carry non-empty reKycFlags, both of which must be resolved
    // BEFORE the paginated query so the page/count are computed over the filtered
    // set. We resolve them tenant-wide (bounded by the tenant's own outlets).
    let where: Prisma.OutletWhereInput = baseWhere;
    if (q.kycStatus) {
      // (a) Latest KycStatus per partner, for the tenant's outlets with an owner. Resolved
      //     FIRST because a flagged outlet whose latest submission is under review must NOT
      //     count as RE_KYC_REQUIRED (the flags persist until approval).
      const partnerRows = await this.prisma.outlet.findMany({
        where: { ...baseWhere, partnerId: { not: null } },
        select: { partnerId: true },
        distinct: ['partnerId'],
      });
      const partnerIds = partnerRows
        .map((o) => o.partnerId)
        .filter((id): id is string => id !== null);
      const latestStatusByPartnerId = new Map<string, KycStatus>();
      if (partnerIds.length > 0) {
        const subs = await this.prisma.kycSubmission.findMany({
          where: { partnerId: { in: partnerIds } },
          select: { partnerId: true, status: true },
          orderBy: { createdAt: 'desc' },
        });
        for (const sub of subs) {
          if (sub.partnerId && !latestStatusByPartnerId.has(sub.partnerId)) {
            latestStatusByPartnerId.set(sub.partnerId, sub.status);
          }
        }
      }

      // (b) Outlets carrying a NON-EMPTY reKycFlags object whose latest submission is NOT
      //     in-flight. reKycFlags is a nullable Json; `{ not: DbNull }` excludes SQL NULL but
      //     NOT an empty {} — post-filter for a non-empty object in JS. A resubmitted (under
      //     review) re-KYC keeps its flags but buckets by its in-flight status, so it is
      //     excluded here (deriveKycStatus applies the identical guard for the display).
      const flagCandidates = await this.prisma.outlet.findMany({
        where: { ...baseWhere, reKycFlags: { not: Prisma.DbNull } },
        select: { id: true, partnerId: true, reKycFlags: true },
      });
      const reKycOutletIds = flagCandidates
        .filter(
          (o) =>
            o.reKycFlags !== null &&
            typeof o.reKycFlags === 'object' &&
            Object.keys(o.reKycFlags as Record<string, unknown>).length > 0 &&
            !(o.partnerId && isKycInFlight(latestStatusByPartnerId.get(o.partnerId))),
        )
        .map((o) => o.id);

      const kycWhere = this.buildKycStatusWhere(
        q.kycStatus,
        latestStatusByPartnerId,
        reKycOutletIds,
      );
      // AND the base scope (incl. search) with the bucket predicate.
      where = { AND: [baseWhere, kycWhere] };
    }

    const [outlets, total] = await Promise.all([
      this.prisma.outlet.findMany({
        where,
        skip,
        take: limit,
        select: OUTLET_LIST_SELECT,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.outlet.count({ where }),
    ]);

    // ── Batched KYC-status lookup (no N+1) ───────────────────────────────────────
    // Collect all distinct partnerIds for outlets that have an owner (post-KYC-start).
    const partnerIds = [...new Set(
      outlets.map((o) => o.partnerId).filter((id): id is string => id !== null),
    )];

    // For each partnerId, fetch only the single latest KycSubmission (ordered by createdAt desc).
    // We do this with a single findMany then group in JS to avoid N+1.
    const latestSubmissions = partnerIds.length > 0
      ? await this.prisma.kycSubmission.findMany({
          where: { partnerId: { in: partnerIds } },
          select: { partnerId: true, status: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        })
      : [];

    // Build a map: partnerId → latest KycStatus
    const latestStatusByPartnerId = new Map<string, KycStatus>();
    for (const sub of latestSubmissions) {
      if (sub.partnerId && !latestStatusByPartnerId.has(sub.partnerId)) {
        // findMany is ordered desc so the first hit per partnerId is the latest
        latestStatusByPartnerId.set(sub.partnerId, sub.status);
      }
    }

    // Per-tenant type DISPLAY labels (displayName ?? code) for the list projection.
    const typeLabelById = await this.loadOutletTypeLabels(user.clientId);
    const mapped = outlets.map((o) => mapOutletListRow(o, latestStatusByPartnerId, typeLabelById));

    // The tenant's enabled outlet types — the FE validates uploads against THESE (not a hardcoded
    // list) so it never green-lights a type the upsert will reject as "Unknown outlet type". Each
    // entry carries the stored `code` (the identifier), the `label` (displayName ?? code) shown
    // in the template + list UI, AND the global `name` — the upload accepts ANY of {code, name,
    // label} as an alias (case-insensitive), which closes the export→re-upload round-trip: the
    // "Download Outlet Master" export emits `displayName ?? name`, so for a type where name ≠ code
    // and no displayName is set, the exported value is the global `name` and must be accepted back.
    // Empty ⇒ no types enabled for this tenant: outlets cannot be added until an operator enables
    // outlet types (the false-success this used to hide). A tenant with no displayName (e.g. Deoleo)
    // ⇒ label === code; `name` is still carried so a renamed global type round-trips.
    const typeConfigs = await this.prisma.outletTypeClientConfig.findMany({
      where: { clientId: user.clientId, isEnabled: true, outletType: { isActive: true } },
      select: { displayName: true, outletType: { select: { code: true, name: true } } },
    });
    const outletTypes = typeConfigs
      .map((c) => ({ code: c.outletType.code, label: c.displayName?.trim() || c.outletType.code, name: c.outletType.name }))
      .sort((a, b) => a.label.localeCompare(b.label));

    return {
      outlets: mapped,
      // Envelope mirrors channel-partners: { page, limit, total, pages }.
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      outletTypes,
    };
  }

  /**
   * GET /v1/admin/outlets/ids — the FULL tenant outlet list, UNPAGINATED, projected
   * to only the 3 fields the FE upload validators + header stats need
   * (outletId, isActive, kycStatus). Replaces the FE's ~23-request page-through of
   * GET /admin/outlets (capped at limit=100) that existed purely to build the
   * client-side validation list.
   *
   * kycStatus is derived with the SAME deriveKycStatus used by list() (shared
   * module-scope fn + isReKycPending helper), so the two never diverge.
   * Envelope is applied globally by TransformInterceptor: { success, data:{ outlets } }.
   */
  async listIds(user: JwtPayload): Promise<{ outlets: Array<{ outletId: string; isActive: boolean; kycStatus: string }> }> {
    const baseWhere: Prisma.OutletWhereInput = { deletedAt: null, clientId: user.clientId };

    // Memory-safety (2026-11-13): still the FULL list (the FE upload validators need every
    // code), but read in keyset chunks of LIST_IDS_CHUNK outlets, each with a one-row-per-
    // partner latest-submission lookup — instead of every outlet + EVERY submission at once.
    const out: Array<{ outletId: string; isActive: boolean; kycStatus: string }> = [];
    let afterId: string | null = null;
    for (;;) {
      const outlets: Array<{
        id: string;
        outletCode: string;
        isActive: boolean;
        partnerId: string | null;
        reKycFlags: Prisma.JsonValue;
        kycIntent: OutletKycIntent | null;
      }> = await this.prisma.outlet.findMany({
        where: afterId ? { ...baseWhere, id: { gt: afterId } } : baseWhere,
        select: {
          id: true,
          outletCode: true,
          isActive: true,
          // Fields needed for real KYC-status derivation (mirrors list()).
          partnerId: true,
          reKycFlags: true,
          kycIntent: true,
        },
        orderBy: { id: 'asc' },
        take: LIST_IDS_CHUNK,
      });
      if (outlets.length === 0) break;

      const partnerIds = [
        ...new Set(outlets.map((o) => o.partnerId).filter((id): id is string => id !== null)),
      ];
      const latestStatusByPartnerId = new Map<string, KycStatus>();
      if (partnerIds.length > 0) {
        // Latest submission per partner (newest createdAt; id breaks a tie) — same rule as
        // list(), one row per partner instead of the partner's whole submission history.
        const latest = await this.prisma.$queryRaw<Array<{ partnerId: string; status: KycStatus }>>(Prisma.sql`
          SELECT DISTINCT ON (s."partnerId") s."partnerId", s."status"
            FROM "kyc_submissions" s
           WHERE s."partnerId" IN (${Prisma.join(partnerIds)})
           ORDER BY s."partnerId", s."createdAt" DESC, s."id" DESC`);
        for (const row of latest) latestStatusByPartnerId.set(row.partnerId, row.status);
      }

      for (const o of outlets) {
        out.push({
          outletId: o.outletCode,
          isActive: o.isActive,
          kycStatus: deriveKycStatus(o.reKycFlags, o.kycIntent, o.partnerId, latestStatusByPartnerId),
        });
      }
      if (outlets.length < LIST_IDS_CHUNK) break;
      afterId = outlets[outlets.length - 1].id;
    }

    return { outlets: out };
  }

  /**
   * GET /v1/admin/outlets/parked — the tenant's currently PARKED outlets, UNPAGINATED,
   * projected to only the fields the FE "Download Parked Outlets" export needs
   * (outletId, name, city). PARKED is the same intent Park sets: kycIntent PARKED on a
   * non-deleted outlet, tenant-scoped by clientId (never cross-tenant).
   * Envelope is applied globally by TransformInterceptor: { success, data:{ outlets } }.
   */
  async listParked(user: JwtPayload) {
    const rows = await this.prisma.outlet.findMany({
      where: { clientId: user.clientId, deletedAt: null, kycIntent: OutletKycIntent.PARKED },
      select: { outletCode: true, name: true, city: true },
      orderBy: { outletCode: 'asc' },
    });

    return {
      outlets: rows.map((o) => ({ outletId: o.outletCode, name: o.name ?? '', city: o.city ?? '' })),
    };
  }

  /**
   * POST /v1/admin/outlets/upsert — persists the Outlet Master upload.
   * Enforces the two write-time invariants (OutletType-by-code + XSR-by-employeeCode,
   * both tenant-scoped), upserts each Outlet on (clientId, outletCode), and (re)tags
   * it to the resolved XSR via SalesUserAssignment. partnerId is left NULL.
   */
  async upsert(user: JwtPayload, dto: UpsertOutletsDto) {
    const clientId = user.clientId;

    // Resolve the tenant's enabled outlet types once (code → id). OutletType is a
    // global catalog; per-tenant enablement lives on OutletTypeClientConfig.
    const typeConfigs = await this.prisma.outletTypeClientConfig.findMany({
      where: { clientId, isEnabled: true },
      select: { displayName: true, outletType: { select: { id: true, code: true, name: true, isActive: true } } },
    });
    // Resolve an upload row's "Outlet Type" value by the stored code, the global `name`, OR the
    // per-tenant displayName alias (all case-insensitive, trimmed). Index codes FIRST so an exact
    // code match always wins on collision (a name/displayName that equals another type's code never
    // overrides it); the `name` pass then fills aliases that don't clash with a code, and the
    // displayName pass fills whatever remains. The global `name` alias closes the export→re-upload
    // round-trip: "Download Outlet Master" emits `displayName ?? name`, so a type with name ≠ code
    // and no displayName exports its `name`, which the upload previously rejected. The stored
    // identifier remains the OutletType id. A tenant with no displayName and name === code adds no
    // extra aliases ⇒ byte-identical to the old code-only map.
    const typeIdByCode = new Map<string, string>();
    for (const c of typeConfigs) {
      if (c.outletType.isActive) typeIdByCode.set(c.outletType.code.toUpperCase(), c.outletType.id);
    }
    for (const c of typeConfigs) {
      if (!c.outletType.isActive) continue;
      const nameAlias = c.outletType.name?.trim().toUpperCase();
      if (nameAlias && !typeIdByCode.has(nameAlias)) typeIdByCode.set(nameAlias, c.outletType.id);
    }
    for (const c of typeConfigs) {
      if (!c.outletType.isActive) continue;
      const alias = c.displayName?.trim().toUpperCase();
      if (alias && !typeIdByCode.has(alias)) typeIdByCode.set(alias, c.outletType.id);
    }

    // The tenant's UPI gate + owner-group uniqueness policy — read once for the whole batch.
    // The UPI gate is the AUTHORITATIVE guard for the payout-mandate column (a UPI row is
    // rejected, not silently coerced, when the tenant has UPI disabled; ANY degrades to
    // bank-only downstream). The policy drives the add-to-parent / un-group checks below.
    const settings = await this.tenantSettings.getEffectiveSettings(clientId);
    const upiEnabled = settings.salesApp.upiEnabled === true;
    // Fall back to today's-behaviour default if a partial settings object is returned.
    const policy: UniquenessPolicy = resolveUniquenessPolicy(settings);

    // Outlet-master geo gate (Bajaj-only: clients.features.outletMasterGeo). Read once for the whole
    // batch directly off the Client row (self-contained; no constructor dependency). When false, the
    // row mapping omits latitude/longitude entirely and the per-row geo validation is skipped, so
    // every non-geo tenant (incl. live Deoleo) is byte-identical to before.
    const c = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { features: true },
    });
    const geoEnabled =
      (c?.features as Record<string, unknown> | null)?.outletMasterGeo === true;

    // Leaf-rung DISPLAY label for user-facing messages (Bajaj: "ISR"; every other tenant incl.
    // Deoleo: "XSR"). The INTERNAL leaf code stays 'XSR' everywhere — only the message vocabulary
    // changes. Client.id IS the tenant slug, so `clientId` is the slug the label resolver keys on.
    const leafLabel = rungDisplayLabel(clientId, 'XSR');

    // ── Owner-group PRELOADS (batched over the LINK rows only) ────────────────────
    // A Parent ID cell only ever does work when it carries a partnerCode (LINK / add-to-parent).
    // A blank cell is a NO-OP (un-grouping is a separate explicit action — ungroupOutlet — so a
    // routine re-upload can never silently un-group). An absent column is likewise untouched.
    // These two lookups are the only BATCHED (set-based) reads; the per-row uniqueness check
    // below is delegated to the frozen helper (checkGroupUniqueness), which issues its own
    // bounded reads per link row — that part is inherently per-row and runs INSIDE the row's
    // transaction so it is race-proof (advisory-locked), not N+1-free.
    const linkRows = dto.rows.filter(
      (r) => r.parentId !== undefined && r.parentId.trim() !== '',
    );
    // parentCode → the resolved PARENT ChannelPartner (must have isParent=true; not soft-deleted).
    const parentByCode = new Map<string, { id: string; isParent: boolean }>();
    // outletCode → the link outlet's current owner details (the add-to-parent uniqueness input).
    const existingByCode = new Map<
      string,
      {
        id: string;
        // The outlet's CURRENT owner group — used to BLOCK a bulk-upload move between groups
        // (un-grouping is a dedicated action only; a re-upload must never silently re-link A→B).
        parentId: string | null;
        partner: {
          id: string;
          panNumber: string | null;
          gstNumber: string | null;
          bankAccountNumber: string | null;
          upiId: string | null;
        } | null;
      }
    >();
    if (linkRows.length > 0) {
      const parentCodes = [
        ...new Set(linkRows.map((r) => (r.parentId ?? '').trim()).filter(Boolean)),
      ];
      if (parentCodes.length > 0) {
        const parents = await this.prisma.channelPartner.findMany({
          // A SOFT-DELETED parent is not a valid link target (F8) — mirror listParents' filter.
          where: { clientId, partnerCode: { in: parentCodes }, deletedAt: null },
          select: { partnerCode: true, id: true, isParent: true },
        });
        for (const p of parents) parentByCode.set(p.partnerCode, { id: p.id, isParent: p.isParent });
      }
      const linkOutletCodes = [
        ...new Set(linkRows.map((r) => r.outletId.trim()).filter(Boolean)),
      ];
      if (linkOutletCodes.length > 0) {
        const existingOutlets = await this.prisma.outlet.findMany({
          where: { clientId, outletCode: { in: linkOutletCodes }, deletedAt: null },
          select: {
            id: true,
            outletCode: true,
            parentId: true,
            partner: {
              select: {
                id: true,
                panNumber: true,
                gstNumber: true,
                bankAccountNumber: true,
                upiId: true,
              },
            },
          },
        });
        for (const o of existingOutlets) {
          existingByCode.set(o.outletCode, { id: o.id, parentId: o.parentId, partner: o.partner });
        }
      }
    }

    const rowResults: UpsertRowResult[] = [];
    let created = 0;
    let updated = 0;
    let reactivated = 0;
    const now = new Date();
    // Per-rep tally of NEWLY CREATED outlets — notify each rep once after the loop
    // (a bulk upload assigning many outlets → one "N new outlets" push per rep, not N).
    const newlyAssigned = new Map<string, number>();

    for (const row of dto.rows) {
      const errors: string[] = [];
      const outletCode = row.outletId.trim();

      // 1. Resolve outlet type (tenant-scoped).
      const outletTypeId = typeIdByCode.get((row.outletType ?? '').trim().toUpperCase());
      if (!outletTypeId) {
        errors.push(`Unknown outlet type: ${row.outletType}`);
      }

      // 2. Resolve XSR (sales hierarchy must already be built).
      let salesUserId: string | null = null;
      const xsrId = (row.xsrId ?? '').trim();
      if (xsrId) {
        const su = await this.prisma.salesUser.findUnique({
          where: { clientId_employeeCode: { clientId, employeeCode: xsrId } },
          select: { id: true, hierarchyLevel: { select: { code: true, name: true } } },
        });
        const suLevel = (su as { hierarchyLevel?: { code?: string | null; name?: string | null } | null } | null)?.hierarchyLevel;
        if (!su) {
          errors.push(`${leafLabel} ${xsrId} not found — upload the sales hierarchy first`);
        } else if (isSideLevel(suLevel?.code)) {
          // ZTMSE: a zonal admin (side position) never holds outlets.
          errors.push(`${xsrId} is a ${suLevel?.name?.trim() || 'zonal admin'}, not a ${leafLabel} — outlets can only be tagged to a ${leafLabel}`);
        } else {
          salesUserId = su.id;
        }
      }

      // 2b. Resolve the payout MANDATE (optional column). Blank → null here (CREATE defaults it
      //     to ANY = free choice; UPDATE leaves the existing value untouched). A non-blank cell must parse to
      //     BANK/UPI/ANY, and a UPI cell is REJECTED when the tenant has UPI disabled.
      let requiredPaymentType: OutletPaymentType | null = null;
      const rawPayout = (row.payoutMethod ?? '').trim();
      if (rawPayout) {
        requiredPaymentType = parseOutletPaymentType(rawPayout);
        if (requiredPaymentType === null) {
          errors.push(`Invalid Payout Method "${row.payoutMethod}" — must be BANK, UPI, or ANY`);
        } else if (requiredPaymentType === OutletPaymentType.UPI && !upiEnabled) {
          errors.push('UPI is disabled for this tenant — cannot set outlet to UPI');
        }
      }

      // 2c. Resolve the Parent ID column (owner-group link). Three intents:
      //       - column ABSENT (undefined)  → leave grouping UNCHANGED (routine re-upload).
      //       - present but BLANK ("")      → NO-OP. Un-grouping is a SEPARATE explicit action
      //         (ungroupOutlet); a blank upload cell NEVER un-groups, so a routine re-upload
      //         that clears the column by accident can't silently dissolve a group.
      //       - a partnerCode ("CPP01")     → LINK / add-to-parent (§4.4). Parent existence /
      //         kind is resolved here from the batched preload; the group-uniqueness check runs
      //         INSIDE the row transaction below (advisory-locked) so a concurrent cross-group
      //         link can't race the read-then-write.
      let linkParentId: string | undefined = undefined;
      if (row.parentId !== undefined) {
        const rawParent = row.parentId.trim();
        if (rawParent) {
          const parent = parentByCode.get(rawParent);
          if (!parent) {
            errors.push(`Parent ID "${rawParent}" not found`);
          } else if (!parent.isParent) {
            errors.push(`"${rawParent}" is not a parent owner — it cannot group outlets`);
          } else {
            linkParentId = parent.id;
          }
        }
        // blank cell → no-op (never un-groups).
      }

      // 2d. Outlet-master geo (Bajaj-only). Validate ONLY when the tenant is geo-enabled AND the cell
      //     is non-blank — a blank cell is a no-op (mapRowToOutletData → undefined → never wipes). An
      //     out-of-range value is a per-row ERROR (mirrors the other errors.push(...) above).
      if (geoEnabled) {
        const rawLat = (row.latitude ?? '').trim();
        if (rawLat) {
          const lat = Number(rawLat);
          if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
            errors.push(`Latitude "${row.latitude}" must be a number between -90 and 90`);
          }
        }
        const rawLng = (row.longitude ?? '').trim();
        if (rawLng) {
          const lng = Number(rawLng);
          if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
            errors.push(`Longitude "${row.longitude}" must be a number between -180 and 180`);
          }
        }
        // Both-or-neither: a lone coordinate is a meaningless point. Require the pair together.
        if (!!rawLat !== !!rawLng) {
          errors.push('Latitude and Longitude must be provided together — fill both or leave both blank');
        }
      }

      if (errors.length > 0 || !outletTypeId) {
        rowResults.push({ rowNum: row.rowNum, outletId: outletCode, status: 'ERROR', action: 'CREATE', errors });
        continue;
      }

      const data = mapRowToOutletData(row, outletTypeId, geoEnabled);

      // 3. Upsert the outlet + (re)tag to the XSR in one transaction. When the row LINKS to a
      //    parent, the add-to-parent uniqueness check runs HERE — inside the same tx, AFTER
      //    acquiring the per-value advisory lock — so the check→write is atomic and race-proof.
      //    A group-fit violation throws RowGroupingError, which is caught below and turned into
      //    a per-row ERROR (keeping the report shape); any other error still aborts the batch.
      let action: 'CREATE' | 'UPDATE' | 'REACTIVATE';
      try {
        action = await this.prisma.$transaction(async (tx) => {
          if (linkParentId !== undefined) {
            // §4.5 GUARD — un-grouping / moving between groups is a DEDICATED action only. An outlet
            // ALREADY grouped under a DIFFERENT parent must NOT be silently moved A→B by a bulk
            // upload; the admin has to un-group it via the dedicated action first. Re-affirming the
            // SAME parent falls through (harmless no-op); linking an ungrouped outlet is allowed.
            const currentParentId = existingByCode.get(outletCode)?.parentId ?? null;
            if (currentParentId && currentParentId !== linkParentId) {
              throw new RowGroupingError(
                'Outlet is already grouped under another parent; un-group it via the dedicated action first',
              );
            }

            // The outlet's OWN owner details must fit the target group — PAN identical to the
            // group + no enforced field colliding with an outlet outside it. A pre-KYC outlet
            // (no partner yet) has no details → passes trivially.
            const cp = existingByCode.get(outletCode)?.partner ?? null;
            // LOCK ORDER (deadlock fix): this tx WRITES the outlet's channel_partners row — the
            // outlet upsert below sets parentId, and the `outlet_group_id_sync` trigger then UPDATEs
            // channel_partners.groupId for the outlet's partner. Every path that holds both the
            // partner row and identity advisory locks must take them in ONE order: partner row
            // FIRST, identity locks SECOND (kyc.service applyBridgeOutcome + partner.service
            // capturePayoutDetails). Taking identity locks first here and the row (via the trigger)
            // second could deadlock against a re-KYC approval / payout capture of the same partner.
            // The identity values are read FROM THE LOCKED ROW (not the pre-tx snapshot) so the
            // lock + check run on what is actually committed. Pre-KYC outlet (no partner) → nothing
            // to lock, details stay null (passes trivially).
            let locked: {
              gstNumber: string | null;
              panNumber: string | null;
              bankAccountNumber: string | null;
              upiId: string | null;
            } | undefined;
            if (cp?.id) {
              const rows = await tx.$queryRaw<
                Array<{
                  gstNumber: string | null;
                  panNumber: string | null;
                  bankAccountNumber: string | null;
                  upiId: string | null;
                }>
              >`SELECT "gstNumber", "panNumber", "bankAccountNumber", "upiId"
                FROM channel_partners WHERE id = ${cp.id} FOR UPDATE`;
              locked = rows?.[0];
            }
            const src = locked ?? cp;
            const details: PartnerIdentityDetails = {
              gstNumber: src?.gstNumber ?? null,
              panNumber: src?.panNumber ?? null,
              bankAccountNumber: src?.bankAccountNumber ?? null,
              upiId: src?.upiId ?? null,
            };
            // Advisory-lock the enforced values (AFTER the partner row lock above), then re-check
            // inside the lock so a concurrent writer of the same value serializes behind us
            // (helper §acquireIdentityLocks).
            await acquireIdentityLocks(tx, { clientId, details, policy });
            const violation = await checkGroupUniqueness(tx, {
              clientId,
              ourParentId: linkParentId,
              details,
              policy,
              exceptPartnerId: cp?.id ?? null,
            });
            if (violation) {
              throw new RowGroupingError(
                violation.reason === 'pan-group-mismatch'
                  ? `${violation.message} Re-KYC the outlet to align its PAN before adding it to this group.`
                  : violation.message,
              );
            }
          }

          const existing = await tx.outlet.findUnique({
            where: { clientId_outletCode: { clientId, outletCode } },
            select: { id: true, isActive: true, deactivatedAt: true },
          });

          // Re-uploading a previously-DEACTIVATED outlet (it was active, then turned
          // off → deactivatedAt set) REACTIVATES it. A still-PENDING outlet (created
          // inactive, never deactivated → deactivatedAt null) is NOT activated here —
          // only KYC approval activates a pending outlet, so a re-upload can't bypass
          // KYC. (buildOutletUpdate deliberately leaves isActive untouched.)
          const reactivate = !!existing && !existing.isActive && existing.deactivatedAt != null;

          const outlet = await tx.outlet.upsert({
            where: { clientId_outletCode: { clientId, outletCode } },
            // CREATE always writes a mandate (blank cell → BANK); parentId only when linked.
            create: buildOutletCreate(
              clientId,
              outletCode,
              data,
              // Blank Payout cell on CREATE → ANY (free choice): the partner picks bank or UPI
              // at KYC/redemption, subject to the tenant UPI gate (upiEnabled=false still forces
              // bank, so Deoleo is unaffected). Was BANK — changed so a blank import doesn't
              // silently mandate a rail (owner, Bajaj free-choice).
              requiredPaymentType ?? OutletPaymentType.ANY,
              linkParentId,
            ),
            // UPDATE only overwrites the mandate when the column was present/non-blank, and
            // only touches parentId when a Parent ID column resolved to a link.
            update: reactivate
              ? {
                  ...buildOutletUpdate(data, requiredPaymentType, linkParentId),
                  isActive: true,
                  reactivatedAt: now,
                  deactivatedAt: null,
                  // Re-opening an outlet for enrollment clears the not-interested intent.
                  kycIntent: null,
                  kycIntentBy: null,
                  kycIntentAt: null,
                }
              : buildOutletUpdate(data, requiredPaymentType, linkParentId),
          });

          // Re-tag: close any active assignment for this outlet, then attach the XSR.
          if (salesUserId) {
            await tx.salesUserAssignment.updateMany({
              where: { outletId: outlet.id, unassignedAt: null },
              data: { unassignedAt: now },
            });
            await tx.salesUserAssignment.create({
              data: { salesUserId, outletId: outlet.id, assignedAt: now },
            });
          }

          return !existing ? ('CREATE' as const) : reactivate ? ('REACTIVATE' as const) : ('UPDATE' as const);
        });
      } catch (e) {
        if (e instanceof RowGroupingError) {
          rowResults.push({
            rowNum: row.rowNum,
            outletId: outletCode,
            status: 'ERROR',
            action: 'CREATE',
            errors: [e.message],
          });
          continue;
        }
        // A lock-conflict abort (P2034 / Postgres 40P01 deadlock / 40001) → a clean 409, never a raw
        // 500. Rows before this one are already committed (per-row tx); the upload is idempotent, so
        // re-uploading the same file resumes safely.
        if (isLockConflictError(e)) {
          throw new ConflictException(
            `Outlet ${outletCode} was being changed by another action at the same time — please re-upload the file.`,
          );
        }
        throw e;
      }

      if (action === 'CREATE') created++;
      else if (action === 'REACTIVATE') reactivated++;
      else updated++;
      // A brand-new outlet assigned to a rep = a new KYC for them to do.
      if (action === 'CREATE' && salesUserId) {
        newlyAssigned.set(salesUserId, (newlyAssigned.get(salesUserId) ?? 0) + 1);
      }
      rowResults.push({ rowNum: row.rowNum, outletId: outletCode, status: 'OK', action, errors: [] });
    }

    // Notify each rep of the new outlet(s) assigned to them for KYC (one push per rep).
    for (const [salesUserId, count] of newlyAssigned) {
      await this.salesNotifications.outletsAssigned(clientId, salesUserId, count);
    }

    const errorRows = rowResults.filter((r) => r.status === 'ERROR');
    return {
      created,
      updated,
      reactivated,
      errors: errorRows,
      rows: rowResults,
      message: `${created} created, ${updated} updated${reactivated ? `, ${reactivated} reactivated` : ''}${errorRows.length ? `, ${errorRows.length} row(s) failed` : ''}`,
    };
  }

  /**
   * Resolve the tenant's owner-group uniqueness policy (which of GST/phone/bank/UPI are enforced;
   * PAN is always on inside the helper). Falls back to today's-behaviour default for a partial
   * settings object. Shared by the dedicated un-group action.
   */
  private async uniquenessPolicy(clientId: string): Promise<UniquenessPolicy> {
    const settings = await this.tenantSettings.getEffectiveSettings(clientId);
    return resolveUniquenessPolicy(settings);
  }

  /**
   * POST /v1/admin/outlets/:outletCode/ungroup — the DEDICATED, explicit un-group action (§4.5).
   * Removes ONE outlet from its owner group. Un-grouping is NEVER triggered by a blank upload
   * cell (that is a no-op) — only by this action — so a routine re-upload can't dissolve a group.
   *
   * Blocked while the child still shares ANY enforced identity detail (PAN always + GST/bank/UPI/
   * phone per tenant policy) with a REMAINING group member: the admin must re-KYC the child to
   * make its details distinct first (else the DB partial-unique backstop would reject it anyway,
   * with a far uglier error). On pass, clears Outlet.parentId — the `outlets` trigger then clears
   * the partner's derived `groupId` automatically (we NEVER write groupId ourselves).
   * GIFSY_ADMIN / CLIENT_ADMIN only (controller @Roles), tenant-scoped by the outlet's own clientId.
   */
  async ungroupOutlet(user: JwtPayload, outletCode: string) {
    const clientId = user.clientId;
    const code = (outletCode ?? '').trim();

    const outlet = await this.prisma.outlet.findFirst({
      where: { clientId, outletCode: code, deletedAt: null },
      select: {
        id: true,
        parentId: true,
        partner: {
          select: {
            id: true,
            phone: true,
            panNumber: true,
            gstNumber: true,
            bankAccountNumber: true,
            upiId: true,
          },
        },
      },
    });
    if (!outlet) throw new NotFoundException(`Outlet ${code} not found`);

    // Already ungrouped → idempotent no-op (nothing to clear, nothing to check).
    if (!outlet.parentId) {
      return { outletCode: code, ungrouped: false, alreadyUngrouped: true };
    }

    const policy = await this.uniquenessPolicy(clientId);
    // SAME shared code path as the group-detail endpoint's `canUngroup` flag (ParentsService.getParent)
    // — the guard and the flag can never diverge.
    const shares = await childSharesDetailWithGroup(this.prisma, {
      clientId,
      parentId: outlet.parentId,
      childOutletId: outlet.id,
      childPartner: outlet.partner,
      policy,
    });
    if (shares) {
      throw new BadRequestException(
        `Cannot un-group ${code} — it still shares identity details with its owner group. Make its details distinct via re-KYC first.`,
      );
    }

    const previousParentId = outlet.parentId;
    await this.prisma.$transaction(async (tx) => {
      // Only Outlet.parentId is cleared — the DB trigger on `outlets` mirrors this into the
      // partner's derived groupId. We never touch channel_partners.groupId directly.
      await tx.outlet.update({ where: { id: outlet.id }, data: { parentId: null } });
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'OUTLET',
          entityId: outlet.id,
          actorId: user.sub,
          oldValues: { parentId: previousParentId },
          newValues: { parentId: null },
          metadata: { action: 'ungroup', outletCode: code },
        },
      });
    });

    return { outletCode: code, ungrouped: true };
  }

  /**
   * Resolve an OutletType id-OR-code to a tenant-ENABLED, active OutletType's id, or null when
   * it doesn't match one. Mirrors the bulk upsert's resolution (outletTypeClientConfig where
   * isEnabled + outletType.isActive) but also accepts an exact id (the single-edit UI may send
   * either). Case-insensitive on the code, exactly like the bulk path's typeIdByCode map.
   */
  private async resolveEnabledOutletTypeId(
    clientId: string,
    idOrCode: string,
  ): Promise<string | null> {
    const raw = (idOrCode ?? '').trim();
    if (!raw) return null;
    const typeConfigs = await this.prisma.outletTypeClientConfig.findMany({
      where: { clientId, isEnabled: true },
      select: { outletType: { select: { id: true, code: true, isActive: true } } },
    });
    const enabled = typeConfigs.map((c) => c.outletType).filter((t) => t.isActive);
    // Accept an exact id match first, then fall back to a case-insensitive code match.
    const byId = enabled.find((t) => t.id === raw);
    if (byId) return byId.id;
    const upper = raw.toUpperCase();
    const byCode = enabled.find((t) => t.code.toUpperCase() === upper);
    return byCode ? byCode.id : null;
  }

  /**
   * Load the tenant's per-outlet-type DISPLAY labels, keyed by OutletType id. Returns ONLY the
   * enabled types that carry a non-blank `OutletTypeClientConfig.displayName`; the list/detail
   * projection then renders `displayName ?? code`. A tenant with no displayName (e.g. Deoleo)
   * yields an EMPTY map ⇒ the projection falls back to the code ⇒ byte-identical to before.
   */
  private async loadOutletTypeLabels(clientId: string): Promise<Map<string, string>> {
    const configs = await this.prisma.outletTypeClientConfig.findMany({
      where: { clientId, isEnabled: true },
      select: { outletTypeId: true, displayName: true },
    });
    const map = new Map<string, string>();
    for (const c of configs) {
      const dn = c.displayName?.trim();
      if (dn) map.set(c.outletTypeId, dn);
    }
    return map;
  }

  /**
   * Fetch ONE outlet (tenant-scoped, non-deleted) and map it to the SAME shape list() returns
   * (via the shared OUTLET_LIST_SELECT + mapOutletListRow). Used as the response of updateOne so
   * the single-edit and the list can never render a different outlet shape. 404 if not found.
   */
  private async getOutletDetail(clientId: string, outletCode: string) {
    const o = await this.prisma.outlet.findFirst({
      where: { clientId, outletCode, deletedAt: null },
      select: OUTLET_LIST_SELECT,
    });
    if (!o) throw new NotFoundException(`Outlet ${outletCode} not found`);

    // Latest-submission lookup for the single owner (mirrors list()'s batched map, size 1).
    const latestStatusByPartnerId = new Map<string, KycStatus>();
    if (o.partnerId) {
      const subs = await this.prisma.kycSubmission.findMany({
        where: { partnerId: o.partnerId },
        select: { partnerId: true, status: true },
        orderBy: { createdAt: 'desc' },
      });
      for (const s of subs) {
        if (s.partnerId && !latestStatusByPartnerId.has(s.partnerId)) {
          latestStatusByPartnerId.set(s.partnerId, s.status);
        }
      }
    }
    const typeLabelById = await this.loadOutletTypeLabels(clientId);
    return mapOutletListRow(o, latestStatusByPartnerId, typeLabelById);
  }

  /**
   * PATCH /v1/admin/outlets/:outletCode — edit ONE outlet's MASTER fields directly (the
   * single-record equivalent of the bulk Outlet Master upsert). Writes ONLY the Outlet row,
   * and ONLY the columns the bulk upsert can change — reusing buildOutletUpdate + the SAME
   * field normalization (trim / nullIfBlank), the SAME outlet-type resolution, and the SAME
   * requiredPaymentType parse + UPI gate — so the single-edit and bulk paths can't diverge.
   *
   * A true PATCH: only the keys PRESENT in the body are written; omitted keys are left as-is.
   * Identity keys (outletCode/ids), grouping (parentId), lifecycle state (isActive/kycIntent/
   * reKycFlags/…), and every ChannelPartner KYC field are NOT accepted here (the DTO doesn't
   * declare them, so the global forbidNonWhitelisted ValidationPipe 400s an attempt to send
   * one) and NEVER written. Tenant-scoped by the outlet's own clientId → a cross-tenant
   * outletCode 404s. GIFSY_ADMIN / CLIENT_ADMIN only (controller @Roles + @RequirePermission).
   */
  async updateOne(user: JwtPayload, outletCode: string, dto: UpdateOutletDto) {
    const clientId = user.clientId;
    const code = (outletCode ?? '').trim();

    // 1. Resolve the target outlet in the CALLER'S tenant (404 otherwise — incl. cross-tenant).
    //    Select the current values of every editable column for the audit before/after.
    const existing = await this.prisma.outlet.findFirst({
      where: { clientId, outletCode: code, deletedAt: null },
      select: {
        id: true,
        outletTypeId: true,
        name: true,
        city: true,
        state: true,
        distributorCode: true,
        distributorName: true,
        beat: true,
        metro: true,
        zone: true,
        programName: true,
        programCategory: true,
        requiredPaymentType: true,
      },
    });
    if (!existing) throw new NotFoundException(`Outlet ${code} not found`);

    // 2. Build the PARTIAL Outlet write data from ONLY the provided fields, applying the SAME
    //    normalization the bulk path uses (trim for the required strings; nullIfBlank for the
    //    nullable columns so a "" clears rather than writing an empty string).
    const data: Partial<OutletWriteData> = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.city !== undefined) data.city = dto.city.trim();
    if (dto.state !== undefined) data.state = dto.state.trim();
    if (dto.distributorCode !== undefined) data.distributorCode = nullIfBlank(dto.distributorCode);
    if (dto.distributorName !== undefined) data.distributorName = nullIfBlank(dto.distributorName);
    if (dto.beat !== undefined) data.beat = nullIfBlank(dto.beat);
    if (dto.metro !== undefined) data.metro = nullIfBlank(dto.metro);
    if (dto.zone !== undefined) data.zone = nullIfBlank(dto.zone);
    if (dto.programName !== undefined) data.programName = nullIfBlank(dto.programName);
    if (dto.programCategory !== undefined) data.programCategory = nullIfBlank(dto.programCategory);

    // 3. outletTypeId — resolve to a tenant-ENABLED, active OutletType (id OR code), like bulk.
    if (dto.outletTypeId !== undefined) {
      const resolved = await this.resolveEnabledOutletTypeId(clientId, dto.outletTypeId);
      if (!resolved) {
        throw new BadRequestException(`Unknown or disabled outlet type: ${dto.outletTypeId}`);
      }
      data.outletTypeId = resolved;
    }

    // 4. requiredPaymentType — SAME parse + tenant UPI gate as the bulk path's payout column.
    let requiredPaymentType: OutletPaymentType | null = null;
    if (dto.requiredPaymentType !== undefined) {
      const parsed = parseOutletPaymentType(dto.requiredPaymentType);
      if (parsed === null) {
        throw new BadRequestException(
          `Invalid Payout Method "${dto.requiredPaymentType}" — must be BANK, UPI, or ANY`,
        );
      }
      if (parsed === OutletPaymentType.UPI) {
        const settings = await this.tenantSettings.getEffectiveSettings(clientId);
        if (settings.salesApp?.upiEnabled !== true) {
          throw new BadRequestException('UPI is disabled for this tenant — cannot set outlet to UPI');
        }
      }
      requiredPaymentType = parsed;
    }

    // 5. Reuse the bulk mapping — buildOutletUpdate assembles the Prisma update payload from the
    //    partial data + the (optional) mandate. parentId is deliberately NOT passed (grouping is
    //    owned by /:outletCode/ungroup) so it can never be written here.
    const updateData = buildOutletUpdate(data, requiredPaymentType);

    // No editable field supplied → no-op: return the current outlet unchanged (no write/audit).
    if (Object.keys(updateData).length === 0) {
      return this.getOutletDetail(clientId, code);
    }

    // 6. Audit before/after over exactly the changed columns (mirrors the ungroup audit row).
    const oldValues: Record<string, string | null> = {};
    const newValues: Record<string, string | null> = {};
    const existingRecord = existing as unknown as Record<string, string | null>;
    const updateRecord = updateData as Record<string, string | null>;
    for (const key of Object.keys(updateData)) {
      oldValues[key] = existingRecord[key];
      newValues[key] = updateRecord[key];
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.outlet.update({ where: { id: existing.id }, data: updateData });
      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'OUTLET',
          entityId: existing.id,
          actorId: user.sub,
          oldValues: oldValues as Prisma.InputJsonObject,
          newValues: newValues as Prisma.InputJsonObject,
          metadata: { action: 'edit-outlet', outletCode: code },
        },
      });
    });

    return this.getOutletDetail(clientId, code);
  }

  /**
   * POST /v1/admin/outlets/rekyc-flag — persists the Re-KYC flag upload.
   * Turns each row into the ReKycFlags JSON (map-driven) and writes it onto
   * Outlet.reKycFlags, tenant-scoped on (clientId, outletCode). All-false rows clear
   * the flags back to SQL NULL (re-KYC no longer pending). Nothing else is touched.
   */
  async rekycFlag(user: JwtPayload, dto: ReKycFlagDto) {
    const clientId = user.clientId;

    const rowResults: ReKycRowResult[] = [];
    let flagged = 0;
    let cleared = 0;

    for (const row of dto.rows) {
      const outletCode = row.outletId.trim();

      if (!outletCode) {
        rowResults.push({ rowNum: row.rowNum, outletId: outletCode, status: 'ERROR', action: 'FLAGGED', errors: ['Outlet ID is required'] });
        continue;
      }

      const flags = buildReKycFlags(row);
      const clearing = isReKycFlagsEmpty(flags);

      const existing = await this.prisma.outlet.findUnique({
        where: { clientId_outletCode: { clientId, outletCode } },
        select: { id: true },
      });
      if (!existing) {
        rowResults.push({ rowNum: row.rowNum, outletId: outletCode, status: 'ERROR', action: clearing ? 'CLEARED' : 'FLAGGED', errors: [`Outlet ${outletCode} not found`] });
        continue;
      }

      // Only Outlet.reKycFlags is written — no other outlet field is touched.
      // DbNull writes a real SQL NULL to the nullable Json column; JS null is not
      // accepted by Prisma's Json input type.
      await this.prisma.outlet.update({
        where: { clientId_outletCode: { clientId, outletCode } },
        data: { reKycFlags: clearing ? Prisma.DbNull : (flags as unknown as Prisma.InputJsonValue) },
      });

      if (clearing) cleared++;
      else flagged++;
      rowResults.push({ rowNum: row.rowNum, outletId: outletCode, status: 'OK', action: clearing ? 'CLEARED' : 'FLAGGED', errors: [] });
    }

    const errorRows = rowResults.filter((r) => r.status === 'ERROR');
    return {
      flagged,
      cleared,
      errors: errorRows,
      rows: rowResults,
      message: `${flagged} flagged${cleared ? `, ${cleared} cleared` : ''}${errorRows.length ? `, ${errorRows.length} row(s) failed` : ''}`,
    };
  }

  /**
   * POST /v1/admin/outlets/bulk-delete — soft-delete by Prisma CUID ids.
   * Sets deletedAt + isActive=false, closes open SalesUserAssignments, writes audit.
   */
  async bulkDelete(user: JwtPayload, dto: BulkDeleteOutletsDto) {
    const clientId = user.clientId;
    const { outletIds } = dto;

    // Scope by the outlet's OWN clientId — ownerless (pre-KYC) outlets have no partner.
    const outlets = await this.prisma.outlet.findMany({
      where: { id: { in: outletIds }, deletedAt: null, clientId },
      select: { id: true },
    });

    if (outlets.length === 0) {
      throw new BadRequestException('No active outlets found for the given IDs');
    }

    const activeOutletIds = outlets.map((o) => o.id);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.outlet.updateMany({
        where: { id: { in: activeOutletIds } },
        data: { deletedAt: now, isActive: false },
      });
      await tx.salesUserAssignment.updateMany({
        where: { outletId: { in: activeOutletIds }, unassignedAt: null },
        data: { unassignedAt: now },
      });
      await tx.auditLog.create({
        data: {
          action: 'DELETE',
          entityType: 'OUTLET',
          entityId: 'BULK',
          actorId: user.sub,
          oldValues: { outletIds: activeOutletIds },
          metadata: { action: 'bulk_soft_delete', count: activeOutletIds.length },
        },
      });
    });

    return {
      deleted: activeOutletIds.length,
      notFound: outletIds.length - activeOutletIds.length,
    };
  }

  /**
   * POST /v1/admin/outlets/deactivate — mark active outlets inactive by outletCode.
   * Closes open SalesUserAssignments so the ISR loses visibility.
   */
  async deactivate(user: JwtPayload, dto: OutletCodesDto) {
    const clientId = user.clientId;
    const { outletCodes } = dto;

    const outlets = await this.prisma.outlet.findMany({
      where: { outletCode: { in: outletCodes }, isActive: true, deletedAt: null, clientId },
      select: { id: true, outletCode: true },
    });

    if (outlets.length === 0) {
      // Benign no-op (nothing active among these codes) — return zero + notFound rather than a 400,
      // consistent with park()/unpark(), so a multi-batch deactivate isn't aborted (and earlier
      // batches discarded) by an all-no-op tail. No write happens.
      return {
        deactivated: 0,
        notFound: outletCodes,
        message: `0 outlet(s) deactivated. ${outletCodes.length} code(s) not found or already inactive.`,
      };
    }

    const activeIds = outlets.map((o) => o.id);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.outlet.updateMany({
        where: { id: { in: activeIds } },
        data: { isActive: false, deactivatedAt: now },
      });
      await tx.salesUserAssignment.updateMany({
        where: { outletId: { in: activeIds }, unassignedAt: null },
        data: { unassignedAt: now },
      });

      // Kick partners whose LAST active outlet was just deactivated: revoke their
      // live sessions so an already-open app stops working immediately (the login
      // + refresh gates in AuthService then block re-entry). A multi-outlet partner
      // who still has an active outlet keeps their session. 3 set-based queries,
      // independent of batch size.
      const deactivated = await tx.outlet.findMany({
        where: { id: { in: activeIds } },
        select: { partnerId: true },
      });
      const partnerIds = [
        ...new Set(deactivated.map((o) => o.partnerId).filter((p): p is string => !!p)),
      ];
      if (partnerIds.length > 0) {
        const stillActive = await tx.outlet.groupBy({
          by: ['partnerId'],
          where: { partnerId: { in: partnerIds }, clientId, isActive: true, deletedAt: null },
        });
        const stillActiveIds = new Set(stillActive.map((g) => g.partnerId));
        const strandedPartnerIds = partnerIds.filter((p) => !stillActiveIds.has(p));
        if (strandedPartnerIds.length > 0) {
          const partners = await tx.channelPartner.findMany({
            where: { id: { in: strandedPartnerIds } },
            select: { userId: true },
          });
          const userIds = partners.map((p) => p.userId).filter((u): u is string => !!u);
          if (userIds.length > 0) {
            // AUTHORITATIVE (1b): STAMP BEFORE REVOKE — stamp the stranded owners, then revoke
            // their live sessions. NOTE (S2, 2026-11-19): stamp + sweep share THIS interactive
            // transaction, so the stamp is NOT visible to other sessions until commit — the
            // "committed stamp" a refresh's post-mint re-read relies on does not exist yet. What
            // actually closes the race is auth.service.refreshToken taking a FOR SHARE lock on
            // the user row inside its claim+mint transaction: our stamp UPDATE (row lock) either
            // makes that refresh WAIT until we commit and then refuse on the stamp, or waits for
            // the refresh to commit first, so its successor is in our sweep's snapshot below.
            // Keep the order user-stamp → session-sweep (same lock order as refresh: no deadlock).
            await tx.user.updateMany({
              where: { id: { in: userIds } },
              data: { sessionsInvalidBefore: now },
            });
            await tx.userSession.updateMany({
              where: { userId: { in: userIds }, revokedAt: null },
              data: { revokedAt: now },
            });
          }
        }
      }
    });

    const notFound = outletCodes.filter((c) => !outlets.some((o) => o.outletCode === c));

    return {
      deactivated: outlets.length,
      notFound,
      message: `${outlets.length} outlet(s) deactivated${notFound.length > 0 ? `. ${notFound.length} code(s) not found or already inactive.` : '.'}`,
    };
  }

  /**
   * POST /v1/admin/outlets/reactivate — flip a genuinely-DEACTIVATED outlet back
   * to active by outletCode.
   *
   * SECURITY: the match REQUIRES `deactivatedAt != null` — i.e. the outlet was once
   * active and then turned off. A KYC-PENDING outlet (created `isActive:false` with
   * `deactivatedAt:null`, never approved) MUST NOT be reachable here: activating it
   * would bypass the KYC-approval gate that is the only intended activator of a
   * pending outlet, inserting a never-vetted outlet into "active" counts and silently
   * clearing a rep's NOT_INTERESTED mark. This mirrors the bulk-upsert reactivate
   * guard (`!isActive && deactivatedAt != null`, see buildOutletUpdate).
   */
  async reactivate(user: JwtPayload, dto: OutletCodesDto) {
    const clientId = user.clientId;
    const { outletCodes } = dto;

    const outlets = await this.prisma.outlet.findMany({
      // `deactivatedAt: { not: null }` selects only rows that were explicitly
      // deactivated (never-approved PENDING outlets have deactivatedAt=null and are
      // excluded). Prisma's `{ not: null }` here is the intended NULL-exclusion,
      // NOT the trap-2 NULL-drop — we WANT to drop the null (pending) rows.
      where: {
        outletCode: { in: outletCodes },
        isActive: false,
        deactivatedAt: { not: null },
        deletedAt: null,
        clientId,
      },
      select: { id: true, outletCode: true },
    });

    if (outlets.length === 0) {
      throw new BadRequestException(
        'No deactivated outlets found for the given outlet codes. ' +
          'A KYC-pending outlet that was never approved cannot be reactivated — ' +
          'only outlets that were previously active and then deactivated.',
      );
    }

    const inactiveIds = outlets.map((o) => o.id);

    await this.prisma.outlet.updateMany({
      where: { id: { in: inactiveIds } },
      // Clear deactivatedAt so a reactivated outlet no longer reads as "deactivated"
      // (e.g. in the Outlet Master export's Deactivated-At column).
      // Also clear the not-interested intent: re-opening an outlet for enrollment
      // (admin-only) un-marks it as "Not Interested".
      data: {
        isActive: true,
        reactivatedAt: new Date(),
        deactivatedAt: null,
        kycIntent: null,
        kycIntentBy: null,
        kycIntentAt: null,
      },
    });

    const notFound = outletCodes.filter((c) => !outlets.some((o) => o.outletCode === c));

    return {
      reactivated: outlets.length,
      notFound,
      message: `${outlets.length} outlet(s) reactivated${notFound.length > 0 ? `. ${notFound.length} code(s) not found or already active.` : '.'}`,
    };
  }

  /**
   * POST /v1/admin/outlets/park — PARK KYC-pending outlets by outletCode so they are
   * FULLY hidden from sales reps (sales.buildOutlets / rollups / getMember all exclude
   * PARKED). Reversible via unpark(). PARKED is a NEW, distinct state — it does NOT touch
   * the NOT_INTERESTED path.
   *
   * SECURITY: only NOT-YET-APPROVED pending outlets are eligible — a pending outlet is
   * created `isActive:false` and only flips to `isActive:true` on KYC approval, so the
   * `isActive:false` filter guarantees an approved/active outlet is SKIPPED (those are
   * removed via Deactivate, not Park). No partner/login exists on a pending outlet, so no
   * session-revoke is needed and a single updateMany suffices.
   */
  async park(user: JwtPayload, dto: OutletCodesDto) {
    const clientId = user.clientId;
    const { outletCodes } = dto;

    // Match TRUE KYC-pending outlets only: non-deleted, not-yet-approved (isActive:false),
    // and NEVER-deactivated (deactivatedAt:null). Approved/active outlets (isActive:true) are
    // excluded → Park never hides a live outlet. Genuinely-deactivated outlets (deactivatedAt
    // set) belong to the deactivate/reactivate lifecycle — keeping Park to deactivatedAt:null
    // keeps the two lifecycles cleanly separate (a deactivated outlet is already hidden; its
    // restore path is reactivate, which requires deactivatedAt!=null).
    const outlets = await this.prisma.outlet.findMany({
      where: {
        outletCode: { in: outletCodes },
        clientId,
        deletedAt: null,
        isActive: false,
        deactivatedAt: null,
        // Skip outlets ALREADY parked so a re-upload doesn't overwrite the original
        // kycIntentBy/At (preserves who first parked it). {not:'PARKED'} drops NULLs, so
        // the {null} OR-branch keeps the common null-intent pending outlets.
        OR: [{ kycIntent: null }, { kycIntent: { not: OutletKycIntent.PARKED } }],
      },
      select: { id: true, outletCode: true },
    });

    if (outlets.length === 0) {
      // Benign no-op (all codes already parked / not pending) — return zero + report every code
      // as notFound rather than a 400, and never write (can't hide a live outlet). This keeps a
      // multi-batch upload from aborting and discarding earlier successful batches on an
      // all-no-op tail batch (the batched FE treats any non-2xx as a hard, work-discarding failure).
      return { parked: 0, notFound: outletCodes };
    }

    const ids = outlets.map((o) => o.id);
    await this.prisma.outlet.updateMany({
      where: { id: { in: ids } },
      data: { kycIntent: OutletKycIntent.PARKED, kycIntentBy: user.sub, kycIntentAt: new Date() },
    });

    const notFound = outletCodes.filter((c) => !outlets.some((o) => o.outletCode === c));

    return { parked: outlets.length, notFound };
  }

  /**
   * POST /v1/admin/outlets/unpark — reverse park(): clear the PARKED intent by outletCode
   * so the outlet is visible to reps again. Only rows currently `kycIntent:'PARKED'` in the
   * caller's tenant are matched, so a NOT_INTERESTED (or clean) outlet is never disturbed.
   */
  async unpark(user: JwtPayload, dto: OutletCodesDto) {
    const clientId = user.clientId;
    const { outletCodes } = dto;

    const outlets = await this.prisma.outlet.findMany({
      where: { outletCode: { in: outletCodes }, clientId, kycIntent: OutletKycIntent.PARKED },
      select: { id: true, outletCode: true },
    });

    if (outlets.length === 0) {
      // Benign no-op (nothing currently parked among these codes) — return zero + notFound rather
      // than a 400, so a multi-batch un-park (or the master upload's un-park step) isn't aborted
      // and earlier successful batches aren't discarded.
      return { unparked: 0, notFound: outletCodes };
    }

    const ids = outlets.map((o) => o.id);
    await this.prisma.outlet.updateMany({
      where: { id: { in: ids } },
      data: { kycIntent: null, kycIntentBy: null, kycIntentAt: null },
    });

    const notFound = outletCodes.filter((c) => !outlets.some((o) => o.outletCode === c));

    return { unparked: outlets.length, notFound };
  }
}
