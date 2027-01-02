import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { istMonthKey } from '../common/ist-date';
import { isGifsyOperator, isTenantAdmin } from '../common/tenant-scope';
import { VisibilityMediaService } from './visibility-media.service';
import { outletContextValues, VisibilityFormSchema } from './visibility-types';
import { EnabledGuide, guidePhotoFields, loadEnabledGuide } from './visibility-guide.read';
import { visibilityUniverseWhere } from './visibility-scope.helper';
import { hasCampaignScopeConfig } from './campaigns/campaigns.contract';
import {
  formatGuideMonth,
  isGuideMediaKey,
  isGuideMonth,
  normalizeGuideText,
  pickGuideVersion,
  resolveExpectedPosm,
  shiftGuideMonth,
  validateGuideGrid,
} from './visibility-guide.resolve';
import {
  DEFAULT_GUIDE_POSM_TYPES,
  GUIDE_CONFLICT_MESSAGE,
  GUIDE_CURRENT_MONTH_NEEDS_COPY,
  GUIDE_MAX_PHOTO_SLOTS,
  GUIDE_SWITCH_GIFSY_ONLY,
  GuideAuditEntityType,
  GuideCampaign,
  GuideCampaignInput,
  GuideHistoryPage,
  GuideOutletInput,
  GuideOutletValues,
  GuideOverview,
  GuidePhotoFieldInput,
  GuidePosmCode,
  GuideResolution,
  GuideValueCount,
  GuideVersionDetail,
  GuideVersionInput,
  GuideVersionSummary,
  VisibilityGuideGrid,
} from './visibility-guide.types';
import type {
  CreateGuideCampaignDto,
  CreateGuideVersionDto,
  GuidePreviewQueryDto,
  SetGuideSettingsDto,
  UpdateGuideCampaignDto,
  UpdateGuideVersionDto,
} from './dto/visibility-guide.dto';

/** A client's guide data as the resolver consumes it (= Lane B's EnabledGuide). */
export type ActiveGuide = EnabledGuide;

const GUIDE_AUDIT_TYPES: GuideAuditEntityType[] = [
  'VISIBILITY_GUIDE',
  'VISIBILITY_GUIDE_VERSION',
  'VISIBILITY_GUIDE_CAMPAIGN',
  'VISIBILITY_GUIDE_IMAGE',
];
const CAMPAIGN_IMAGE_CODES: GuidePosmCode[] = ['WINDOW', 'SELF_TALKER'];
const CODE_RE = /^[A-Za-z0-9_-]+$/;
const HISTORY_PAGE_SIZE = 50;
/** Per-client cache of the ENABLED guide (versions + live campaigns), §4. */
export const GUIDE_CACHE_TTL_MS = 60_000;

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
}

function imageMap(v: unknown): Partial<Record<GuidePosmCode, string>> {
  const out: Partial<Record<GuidePosmCode, string>> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const code of CAMPAIGN_IMAGE_CODES) {
    const k = (v as Record<string, unknown>)[code];
    if (typeof k === 'string' && k) out[code] = k;
  }
  return out;
}

type CampaignRow = {
  id: string;
  name: string;
  brandCode: string | null;
  brandLabel: string;
  startMonth: string;
  endMonth: string;
  states: Prisma.JsonValue;
  subPrograms: Prisma.JsonValue;
  images: Prisma.JsonValue;
  replaceSlot: number | null;
  archivedAt: Date | null;
  updatedAt: Date;
};

/**
 * D5a — the guide's photo slot count: the largest programme-rule photoCount over the given grids; GUIDE_MAX_PHOTO_SLOTS
 * when no grid has a rule yet (a campaign can be prepared before the guide's rules exist).
 */
export function guidePhotoSlotCount(grids: unknown[]): number {
  let max = 0;
  for (const g of grids) {
    const rules = g && typeof g === 'object' ? (g as { programmeRules?: unknown }).programmeRules : undefined;
    for (const r of Array.isArray(rules) ? rules : []) {
      const n = (r as { photoCount?: unknown })?.photoCount;
      if (typeof n === 'number' && Number.isInteger(n) && n > max) max = n;
    }
  }
  return max > 0 ? Math.min(max, GUIDE_MAX_PHOTO_SLOTS) : GUIDE_MAX_PHOTO_SLOTS;
}

function campaignInput(c: CampaignRow): GuideCampaignInput {
  return {
    id: c.id,
    name: c.name,
    brandCode: c.brandCode,
    brandLabel: c.brandLabel,
    startMonth: c.startMonth,
    endMonth: c.endMonth,
    states: stringList(c.states),
    subPrograms: stringList(c.subPrograms),
    images: imageMap(c.images),
    replaceSlot: c.replaceSlot ?? null,
    archivedAt: c.archivedAt,
  };
}

/**
 * The client's versions + non-archived campaigns REGARDLESS of the enabled switch — for the editor's
 * "Test an outlet" preview only (the read paths use Lane B's `loadEnabledGuide`, via getActiveGuide).
 */
async function loadGuideData(prisma: PrismaService, clientId: string): Promise<ActiveGuide> {
  const [versions, campaigns] = await Promise.all([
    prisma.visibilityGuideVersion.findMany({
      where: { clientId },
      select: { id: true, validFromMonth: true, grid: true },
      orderBy: { validFromMonth: 'asc' },
    }),
    prisma.visibilityGuideCampaign.findMany({
      where: { clientId, archivedAt: null },
      orderBy: [{ startMonth: 'asc' }, { name: 'asc' }],
    }),
  ]);
  return {
    versions: versions.map((v) => ({
      id: v.id,
      validFromMonth: v.validFromMonth,
      grid: v.grid as unknown as VisibilityGuideGrid,
    })),
    campaigns: campaigns.map(campaignInput),
  };
}

/** 'YYYY-MM' shifted by n months — now in the pure leaf visibility-guide.resolve (re-exported for existing importers). */
export { shiftGuideMonth };

function emptyGrid(): VisibilityGuideGrid {
  return {
    brands: [],
    posmTypes: DEFAULT_GUIDE_POSM_TYPES.map((p) => ({ ...p })),
    images: {},
    programmeRules: [],
    stateRows: [],
  };
}

/** Key-order-independent JSON (jsonb does not keep key order) — used to compare two stored grids. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

// D-F2 / owner 2026-11-29 refusal texts live in the shared contract (mirrored to the platform); re-exported here.
export { GUIDE_CURRENT_MONTH_NEEDS_COPY, GUIDE_SWITCH_GIFSY_ONLY };

/** Trim, collapse spaces, drop empties and normalised duplicates (first spelling kept). */
function cleanValues(values: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values ?? []) {
    const v = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    const k = normalizeGuideText(v);
    if (!v || seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

/** Preview result (GET /guide/preview). */
export interface GuidePreviewResult {
  /** Whether the guide is switched ON for reps / reviewers (preview works either way). */
  guideEnabled: boolean;
  month: string;
  outlet: {
    outletCode: string | null;
    name: string | null;
    state: string | null;
    programName: string | null;
    programCategory: string | null;
    /** Only for an outlet-code preview: is it in visibility scope today? */
    inScope: boolean | null;
  };
  photoFields: GuidePhotoFieldInput[];
  resolution: GuideResolution;
}

/** GET /guide/outlet-values — the contract shape plus how many in-scope outlets lack a state / sub-programme. */
export type GuideOutletValuesResult = GuideOutletValues & {
  versionId: string | null;
  missing: { state: number; subProgramme: number };
};

/**
 * VisibilityGuideService — the Visibility GUIDE ("what to photograph") editor + the cached read entry
 * point. Design: platform/docs/plans/VISIBILITY-GUIDE-DESIGN.md §2 (locks / audit / 409 / cache) + §4.
 *
 * DISPLAY ONLY (D1): nothing here touches approval, eligibility or report totals.
 * Every method is pinned to the caller's (assumed) `clientId` — another client's ids answer 404. Every
 * route requires visibility ON + PHOTO_APPROVAL mode (fail-closed 403). Writes are audited IN THE SAME
 * TRANSACTION (entityType VISIBILITY_GUIDE*, old/new, metadata {clientId, role, gifsyAssumed, month})
 * and bust the per-client 60 s cache.
 */
@Injectable()
export class VisibilityGuideService {
  private readonly cache = new Map<string, { at: number; guide: ActiveGuide | null }>();
  /** Per-client write generation (see getActiveGuide). */
  private readonly generation = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantService,
    private readonly tenantSettings: TenantSettingsService,
    private readonly media: VisibilityMediaService,
  ) {}

  /** Clock seam (tests). */
  protected now(): Date {
    return new Date();
  }

  /** The current IST month 'YYYY-MM' (the lock boundary). */
  currentMonth(): string {
    return istMonthKey(this.now());
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Read paths (Lane B) — cached
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * The client's ENABLED guide (versions + non-archived campaigns), cached per client for 60 s and busted
   * on every write on this instance. null = no guide / disabled → emit no `guide` key.
   *
   * Staleness: a per-client GENERATION counter is bumped on every write (invalidate); a load only stores its result
   * when the generation is unchanged since the load started, so a read racing a write can never re-cache the
   * pre-write guide on this instance. Other Cloud Run instances keep their copy for up to the 60 s TTL (by design,
   * §4 — there is no cross-instance bust).
   */
  async getActiveGuide(clientId: string): Promise<ActiveGuide | null> {
    const hit = this.cache.get(clientId);
    const t = Date.now();
    if (hit && t - hit.at < GUIDE_CACHE_TTL_MS) return hit.guide;
    const gen = this.generation.get(clientId) ?? 0;
    // D-F3: a tenant that cannot have a guide (visibility OFF — Deoleo — or not photo-approval mode) never touches the
    // guide tables, so a missing / broken table can never reach it. Both reads are cached tenant settings.
    const guide = (await this.tenantMayUseGuide(clientId)) ? await loadEnabledGuide(this.prisma, clientId) : null;
    if ((this.generation.get(clientId) ?? 0) === gen) this.cache.set(clientId, { at: t, guide });
    return guide;
  }

  /**
   * The tenant-level gate in front of every guide READ: visibility switched ON (cached effective settings — the guide
   * is display-only, so the ≤5 min settings cache is acceptable here; the editor routes keep the UNCACHED check) AND
   * PHOTO_APPROVAL capture mode. There is no guide-specific tenant feature flag; the guide row itself is the switch.
   */
  async tenantMayUseGuide(clientId: string): Promise<boolean> {
    const settings = await this.tenantSettings.getEffectiveSettings(clientId);
    if (settings?.visibilityEnabled !== true) return false;
    return (await this.tenant.resolveVisibilityCaptureMode(clientId)) === 'PHOTO_APPROVAL';
  }

  /** True when the client has an enabled guide (cached). */
  async isGuideEnabled(clientId: string): Promise<boolean> {
    return (await this.getActiveGuide(clientId)) !== null;
  }

  /**
   * THE read-path entry point (review dialog / rep sheet / export). Returns the resolver output for the
   * outlet in `month`, or null when the client has no enabled guide (→ no `guide` key anywhere).
   * `month` 'YYYY-MM' (review: capture windowKey.slice(0,7); rep: current IST month); an invalid month throws.
   * `applicablePhotoFields`: the CAMERA fields that apply to this outlet/capture, in form order.
   */
  async resolveForOutlet(
    clientId: string,
    outlet: GuideOutletInput,
    month: string,
    applicablePhotoFields: GuidePhotoFieldInput[],
  ): Promise<GuideResolution | null> {
    const guide = await this.getActiveGuide(clientId);
    if (!guide) return null;
    return resolveExpectedPosm(guide.versions, guide.campaigns, outlet, month, applicablePhotoFields);
  }

  /** Drop the cached guide for a client (called after every committed write). */
  invalidate(clientId: string): void {
    this.generation.set(clientId, (this.generation.get(clientId) ?? 0) + 1);
    this.cache.delete(clientId);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Gates
  // ───────────────────────────────────────────────────────────────────────────

  private async assertAccess(user: JwtPayload): Promise<string> {
    // Gifsy operators (owner or a GIFSY_STAFF whose GifsyRole grants the route permission — PermissionGuard) and the
    // tenant's own admin. An operator works on a tenant only while ASSUMED into it (un-assumed clientId 'gifsy' has
    // visibility off → 403 below).
    if (!isGifsyOperator(user) && !isTenantAdmin(user)) {
      throw new ForbiddenException('Only Gifsy operators or a client admin can manage the visibility guide.');
    }
    const clientId = user.clientId;
    if (!clientId) throw new ForbiddenException('No tenant context.');
    if (!(await this.tenant.resolveVisibilityEnabled(clientId))) {
      throw new ForbiddenException('Visibility is not enabled for this tenant.');
    }
    const mode = await this.tenant.resolveVisibilityCaptureMode(clientId);
    if (mode !== 'PHOTO_APPROVAL') {
      throw new ForbiddenException('Visibility photo-approval mode is not active for this tenant.');
    }
    return clientId;
  }

  private parseExpected(expected: string | null | undefined): Date {
    const d = typeof expected === 'string' ? new Date(expected) : null;
    if (!d || Number.isNaN(d.getTime())) {
      throw new BadRequestException('expectedUpdatedAt must be the updatedAt you loaded (an ISO date).');
    }
    return d;
  }

  private audit(
    tx: Prisma.TransactionClient,
    user: JwtPayload,
    clientId: string,
    entityType: GuideAuditEntityType,
    entityId: string,
    action: 'CREATE' | 'UPDATE' | 'DELETE',
    oldValues: unknown,
    newValues: unknown,
    month: string | null,
  ) {
    const json = (v: unknown) =>
      v === null || v === undefined ? Prisma.DbNull : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);
    return tx.auditLog.create({
      data: {
        action,
        entityType,
        entityId,
        actorId: user.sub,
        oldValues: json(oldValues),
        newValues: json(newValues),
        metadata: {
          clientId,
          role: user.role,
          gifsyAssumed: isGifsyOperator(user) && !!user.assumed,
          month,
        },
      },
    });
  }

  private async userNames(ids: Array<string | null>): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((i): i is string => !!i))];
    if (unique.length === 0) return new Map();
    const users = await this.prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  private versionSummary(
    v: { id: string; validFromMonth: string; updatedAt: Date; updatedById: string | null },
    names: Map<string, string>,
    current: string,
  ): GuideVersionSummary {
    return {
      id: v.id,
      validFromMonth: v.validFromMonth,
      locked: v.validFromMonth < current,
      updatedAt: v.updatedAt.toISOString(),
      updatedById: v.updatedById,
      updatedByName: v.updatedById ? names.get(v.updatedById) ?? null : null,
    };
  }

  private campaignOut(c: CampaignRow, current: string): GuideCampaign {
    return {
      id: c.id,
      name: c.name,
      brandCode: c.brandCode,
      brandLabel: c.brandLabel,
      startMonth: c.startMonth,
      endMonth: c.endMonth,
      states: stringList(c.states),
      subPrograms: stringList(c.subPrograms),
      images: imageMap(c.images),
      replaceSlot: c.replaceSlot ?? null,
      archivedAt: c.archivedAt ? c.archivedAt.toISOString() : null,
      started: c.startMonth <= current,
      updatedAt: c.updatedAt.toISOString(),
    };
  }

  /** The capture form's CAMERA field ids (what `slotFieldIds` may reference). */
  private async formPhotoFieldIds(clientId: string): Promise<{ schema: VisibilityFormSchema | null; ids: string[] }> {
    const form = await this.prisma.visibilityForm.findUnique({ where: { clientId }, select: { formSchema: true } });
    const schema = (form?.formSchema ?? null) as unknown as VisibilityFormSchema | null;
    const ids = (schema?.fields ?? []).filter((f) => f?.type === 'CAMERA').map((f) => f.id);
    return { schema, ids };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Overview + settings
  // ───────────────────────────────────────────────────────────────────────────

  async getOverview(user: JwtPayload): Promise<GuideOverview> {
    const clientId = await this.assertAccess(user);
    const current = this.currentMonth();
    const [guide, versions, campaigns] = await Promise.all([
      this.prisma.visibilityGuide.findUnique({ where: { clientId } }),
      this.prisma.visibilityGuideVersion.findMany({
        where: { clientId },
        select: { id: true, validFromMonth: true, updatedAt: true, updatedById: true, grid: true },
        orderBy: { validFromMonth: 'asc' },
      }),
      this.prisma.visibilityGuideCampaign.findMany({
        where: { clientId },
        orderBy: [{ startMonth: 'asc' }, { name: 'asc' }],
      }),
    ]);
    const names = await this.userNames(versions.map((v) => v.updatedById));
    return {
      enabled: !!guide?.enabled,
      currentMonth: current,
      updatedAt: guide ? guide.updatedAt.toISOString() : null,
      versions: versions.map((v) => this.versionSummary(v, names, current)),
      campaigns: campaigns.map((c) => this.campaignOut(c, current)),
      photoSlots: guidePhotoSlotCount(versions.map((v) => v.grid)),
    };
  }

  /**
   * PUT /settings — switch the guide on/off (emergency off). Owner decision 2026-11-29: ONLY Gifsy (an operator assumed
   * into the tenant) may flip it; a client admin edits the content but never the switch — including creating the row
   * switched on before Gifsy has ever touched it.
   */
  async setSettings(user: JwtPayload, dto: SetGuideSettingsDto): Promise<{ enabled: boolean; updatedAt: string }> {
    if (!isGifsyOperator(user)) throw new ForbiddenException(GUIDE_SWITCH_GIFSY_ONLY);
    const clientId = await this.assertAccess(user);
    if (dto.expectedUpdatedAt === undefined) {
      throw new BadRequestException(
        'expectedUpdatedAt is required: the guide updatedAt you loaded, or null when there was no guide yet.',
      );
    }
    const current = this.currentMonth();
    const result = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.visibilityGuide.findUnique({ where: { clientId } });
      if (existing) {
        // A row exists → the editor must send the updatedAt it loaded (null means it saw no row: someone else
        // created it meanwhile → 409).
        if (dto.expectedUpdatedAt === null) throw new ConflictException(GUIDE_CONFLICT_MESSAGE);
        const expected = this.parseExpected(dto.expectedUpdatedAt);
        const upd = await tx.visibilityGuide.updateMany({
          where: { clientId, updatedAt: expected },
          data: { enabled: dto.enabled, updatedById: user.sub },
        });
        if (upd.count === 0) throw new ConflictException(GUIDE_CONFLICT_MESSAGE);
        const row = await tx.visibilityGuide.findUniqueOrThrow({ where: { clientId } });
        await this.audit(tx, user, clientId, 'VISIBILITY_GUIDE', row.id, 'UPDATE',
          { enabled: existing.enabled }, { enabled: row.enabled }, current);
        return row;
      }
      // No row yet → the editor must say so explicitly (null); a stamp means it loaded a row that is gone → 409.
      if (dto.expectedUpdatedAt !== null) throw new ConflictException(GUIDE_CONFLICT_MESSAGE);
      const row = await tx.visibilityGuide.create({ data: { clientId, enabled: dto.enabled, updatedById: user.sub } });
      await this.audit(tx, user, clientId, 'VISIBILITY_GUIDE', row.id, 'CREATE', null, { enabled: row.enabled }, current);
      return row;
    });
    this.invalidate(clientId);
    return { enabled: result.enabled, updatedAt: result.updatedAt.toISOString() };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Versions
  // ───────────────────────────────────────────────────────────────────────────

  private async findVersion(clientId: string, id: string) {
    const v = await this.prisma.visibilityGuideVersion.findFirst({ where: { id, clientId } });
    if (!v) throw new NotFoundException('Guide version not found.');
    return v;
  }

  private async versionDetail(
    v: { id: string; validFromMonth: string; updatedAt: Date; updatedById: string | null; grid: Prisma.JsonValue },
  ): Promise<GuideVersionDetail> {
    const names = await this.userNames([v.updatedById]);
    return { ...this.versionSummary(v, names, this.currentMonth()), grid: v.grid as unknown as VisibilityGuideGrid };
  }

  async getVersion(user: JwtPayload, id: string): Promise<GuideVersionDetail> {
    const clientId = await this.assertAccess(user);
    return this.versionDetail(await this.findVersion(clientId, id));
  }

  /** POST /versions — a new version from `validFromMonth` (>= current IST month), optionally a copy. */
  async createVersion(user: JwtPayload, dto: CreateGuideVersionDto): Promise<GuideVersionDetail> {
    const clientId = await this.assertAccess(user);
    const current = this.currentMonth();
    if (!isGuideMonth(dto.validFromMonth)) throw new BadRequestException('Month must be YYYY-MM.');
    if (dto.validFromMonth < current) {
      throw new BadRequestException(
        `A new version can start ${formatGuideMonth(current)} at the earliest — past months are locked.`,
      );
    }
    // D-F2: a version from THIS month is live at once, so it must start as a copy — an empty one would replace the rule
    // reps / reviewers are using right now. Exception: the client's FIRST version (nothing exists to copy; an empty
    // first version reads exactly like "no version yet" — "No guide yet" everywhere).
    if (dto.validFromMonth === current && !dto.copyFromVersionId) {
      const existing = await this.prisma.visibilityGuideVersion.count({ where: { clientId } });
      if ((existing ?? 0) > 0) throw new BadRequestException(GUIDE_CURRENT_MONTH_NEEDS_COPY);
    }
    let grid: VisibilityGuideGrid = emptyGrid();
    if (dto.copyFromVersionId) {
      const src = await this.findVersion(clientId, dto.copyFromVersionId);
      grid = src.grid as unknown as VisibilityGuideGrid;
    }
    const dup = await this.prisma.visibilityGuideVersion.findFirst({
      where: { clientId, validFromMonth: dto.validFromMonth },
      select: { id: true },
    });
    if (dup) {
      throw new ConflictException(`A version starting ${formatGuideMonth(dto.validFromMonth)} already exists.`);
    }
    let created;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const row = await tx.visibilityGuideVersion.create({
          data: {
            clientId,
            validFromMonth: dto.validFromMonth,
            grid: grid as unknown as Prisma.InputJsonValue,
            createdById: user.sub,
            updatedById: user.sub,
          },
        });
        await this.audit(tx, user, clientId, 'VISIBILITY_GUIDE_VERSION', row.id, 'CREATE', null,
          { validFromMonth: row.validFromMonth, copyFromVersionId: dto.copyFromVersionId ?? null, grid },
          row.validFromMonth);
        return row;
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(`A version starting ${formatGuideMonth(dto.validFromMonth)} already exists.`);
      }
      throw e;
    }
    this.invalidate(clientId);
    return this.versionDetail(created);
  }

  /** PUT /versions/:id — replace the grid (current/future versions only; optimistic-concurrency 409). */
  async updateVersion(user: JwtPayload, id: string, dto: UpdateGuideVersionDto): Promise<GuideVersionDetail> {
    const clientId = await this.assertAccess(user);
    const current = this.currentMonth();
    const existing = await this.findVersion(clientId, id);
    if (existing.validFromMonth < current) {
      throw new BadRequestException(
        `The version from ${formatGuideMonth(existing.validFromMonth)} is locked — past months keep their rule. ` +
          `Copy it to a new version from ${formatGuideMonth(current)} to change the guide.`,
      );
    }
    const expected = this.parseExpected(dto.expectedUpdatedAt);
    const { ids } = await this.formPhotoFieldIds(clientId);
    const errors = validateGuideGrid(dto.grid, { clientId, photoFieldIds: ids });
    if (errors.length > 0) {
      // The global AllExceptionsFilter forwards only `message` (→ `error`) and an opt-in `details` object.
      throw new BadRequestException({
        message: `The guide has ${errors.length} problem(s): ${errors.join(' | ')}`,
        details: { errors },
      });
    }
    const grid = dto.grid as unknown as Prisma.InputJsonValue;
    const updated = await this.prisma.$transaction(async (tx) => {
      const upd = await tx.visibilityGuideVersion.updateMany({
        where: { id, clientId, updatedAt: expected },
        data: { grid, updatedById: user.sub },
      });
      if (upd.count === 0) throw new ConflictException(GUIDE_CONFLICT_MESSAGE);
      const row = await tx.visibilityGuideVersion.findUniqueOrThrow({ where: { id } });
      await this.audit(tx, user, clientId, 'VISIBILITY_GUIDE_VERSION', id, 'UPDATE',
        { grid: existing.grid }, { grid: row.grid }, row.validFromMonth);
      return row;
    });
    this.invalidate(clientId);
    return this.versionDetail(updated);
  }

  /**
   * DELETE /versions/:id — future versions (drafts), plus (D-F2) a THIS-month version that is still identical to the
   * version in effect before it (or an untouched empty first version): deleting it changes nothing reps / reviewers
   * see, so an accidental "new version from this month" can be undone. Any edited current version stays.
   */
  async deleteVersion(user: JwtPayload, id: string): Promise<{ deleted: true; id: string }> {
    const clientId = await this.assertAccess(user);
    const current = this.currentMonth();
    const existing = await this.findVersion(clientId, id);
    const undoableCurrent =
      existing.validFromMonth === current && (await this.sameAsPredecessor(clientId, existing.validFromMonth, existing.grid));
    if (existing.validFromMonth <= current && !undoableCurrent) {
      throw new BadRequestException(
        `The version from ${formatGuideMonth(existing.validFromMonth)} is already in use — only a future version (or a version from this month that is still an unchanged copy) can be deleted.`,
      );
    }
    await this.prisma.$transaction(async (tx) => {
      const del = await tx.visibilityGuideVersion.deleteMany({ where: { id, clientId } });
      if (del.count === 0) throw new ConflictException(GUIDE_CONFLICT_MESSAGE);
      await this.audit(tx, user, clientId, 'VISIBILITY_GUIDE_VERSION', id, 'DELETE',
        { validFromMonth: existing.validFromMonth, grid: existing.grid }, null, existing.validFromMonth);
    });
    this.invalidate(clientId);
    return { deleted: true, id };
  }

  /** True when `grid` equals the grid of the version in effect just before `month` (none → an empty grid). */
  private async sameAsPredecessor(clientId: string, month: string, grid: Prisma.JsonValue): Promise<boolean> {
    const earlier = await this.prisma.visibilityGuideVersion.findMany({
      where: { clientId, validFromMonth: { lt: month } },
      select: { id: true, validFromMonth: true, grid: true },
    });
    const prev = pickGuideVersion(earlier ?? [], shiftGuideMonth(month, -1));
    return stableJson(grid) === stableJson(prev ? prev.grid : emptyGrid());
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Campaigns
  // ───────────────────────────────────────────────────────────────────────────

  private async findCampaign(clientId: string, id: string) {
    const c = await this.prisma.visibilityGuideCampaign.findFirst({ where: { id, clientId } });
    if (!c) throw new NotFoundException('Campaign not found.');
    return c;
  }

  private checkCampaignImages(clientId: string, images: Record<string, unknown> | undefined): Partial<Record<GuidePosmCode, string>> {
    const out: Partial<Record<GuidePosmCode, string>> = {};
    for (const [k, v] of Object.entries(images ?? {})) {
      if (!CAMPAIGN_IMAGE_CODES.includes(k as GuidePosmCode)) {
        throw new BadRequestException(`Campaign image "${k}": must be WINDOW or SELF_TALKER.`);
      }
      if (v === null || v === undefined || v === '') continue;
      if (!isGuideMediaKey(v, clientId)) {
        throw new BadRequestException(`Campaign image "${k}": must be an image uploaded to this client's guide.`);
      }
      out[k as GuidePosmCode] = v as string;
    }
    return out;
  }

  private checkCampaignText(name: string, brandLabel: string, brandCode: string | null | undefined): void {
    if (!name.trim()) throw new BadRequestException('Campaign name is required.');
    if (!brandLabel.trim()) throw new BadRequestException('Campaign brand is required.');
    if (brandCode && !CODE_RE.test(brandCode)) {
      throw new BadRequestException('Campaign brand code must use only letters, numbers, "_" or "-".');
    }
  }

  private checkFutureSpan(start: string, end: string, current: string): void {
    if (!isGuideMonth(start) || !isGuideMonth(end)) throw new BadRequestException('Months must be YYYY-MM.');
    if (start < current) {
      throw new BadRequestException(
        `A campaign can start ${formatGuideMonth(current)} at the earliest — past months are locked.`,
      );
    }
    if (end < start) throw new BadRequestException('The end month must be the same as or after the start month.');
  }

  /** D5a — this client's guide photo slot count (see guidePhotoSlotCount). */
  private async photoSlotCount(clientId: string): Promise<number> {
    const versions = await this.prisma.visibilityGuideVersion.findMany({ where: { clientId }, select: { grid: true } });
    return guidePhotoSlotCount(versions.map((v) => v.grid));
  }

  /** D5a — "Can replace": null (any photo) or a whole number 1..<the guide's photo slots>. */
  private async checkReplaceSlot(clientId: string, v: number | null): Promise<number | null> {
    if (v === null) return null;
    const slots = await this.photoSlotCount(clientId);
    if (!Number.isInteger(v) || v < 1 || v > slots) {
      throw new BadRequestException(
        slots === 1
          ? 'This guide has 1 photo — the campaign can replace Photo 1 or any photo.'
          : `This guide has ${slots} photos — the campaign can replace Photo 1 to Photo ${slots}, or any photo.`,
      );
    }
    return v;
  }

  async createCampaign(user: JwtPayload, dto: CreateGuideCampaignDto): Promise<GuideCampaign> {
    const clientId = await this.assertAccess(user);
    const current = this.currentMonth();
    this.checkCampaignText(dto.name, dto.brandLabel, dto.brandCode);
    this.checkFutureSpan(dto.startMonth, dto.endMonth, current);
    const images = this.checkCampaignImages(clientId, dto.images);
    // D5a: absent = Photo 1 (the owner's default for a new campaign); null = any photo.
    const replaceSlot = await this.checkReplaceSlot(clientId, dto.replaceSlot === undefined ? 1 : dto.replaceSlot);
    const data = {
      name: dto.name.trim(),
      brandCode: dto.brandCode ? dto.brandCode : null,
      brandLabel: dto.brandLabel.trim(),
      startMonth: dto.startMonth,
      endMonth: dto.endMonth,
      states: cleanValues(dto.states),
      subPrograms: cleanValues(dto.subPrograms),
      images,
      replaceSlot,
    };
    const row = await this.prisma.$transaction(async (tx) => {
      const c = await tx.visibilityGuideCampaign.create({
        data: { clientId, ...data, createdById: user.sub, updatedById: user.sub },
      });
      await this.audit(tx, user, clientId, 'VISIBILITY_GUIDE_CAMPAIGN', c.id, 'CREATE', null, data, c.startMonth);
      return c;
    });
    this.invalidate(clientId);
    return this.campaignOut(row, current);
  }

  /**
   * PUT /campaigns/:id. Not started (startMonth > current): any field. Started: only `endMonth` (>= current
   * month), `replaceSlot` (D5a — display only, so the owner can correct a live campaign) or `endNow`.
   * Ended (endMonth < current) or archived: read-only.
   * End now = endMonth := current IST month — the campaign still shows for the rest of THIS month (reps were
   * already told; reviewers of this month's captures still see it) and stops from next month. A campaign that
   * has not started yet is deleted instead (DELETE), never "ended".
   */
  async updateCampaign(user: JwtPayload, id: string, dto: UpdateGuideCampaignDto): Promise<GuideCampaign> {
    const clientId = await this.assertAccess(user);
    const current = this.currentMonth();
    const existing = await this.findCampaign(clientId, id);
    const expected = this.parseExpected(dto.expectedUpdatedAt);
    if (existing.archivedAt) throw new BadRequestException('This campaign has been ended — it can no longer be changed.');
    const started = existing.startMonth <= current;
    if (started && existing.endMonth < current) {
      throw new BadRequestException(
        `This campaign ended in ${formatGuideMonth(existing.endMonth)} — past months are locked.`,
      );
    }

    // D5a: a CHANGED "Can replace" is validated against the guide's photo slots (an unchanged one is kept as stored).
    const replaceSlotData: { replaceSlot?: number | null } =
      dto.replaceSlot === undefined || dto.replaceSlot === existing.replaceSlot
        ? {}
        : { replaceSlot: await this.checkReplaceSlot(clientId, dto.replaceSlot) };

    // A started campaign: only endMonth / replaceSlot (/ End now) may change — a changed locked field is refused, with or
    // without End now (audit r2 #11: End now never silently ignores other edits).
    if (started) {
      const changed = (k: keyof UpdateGuideCampaignDto, stored: unknown) => {
        const v = dto[k];
        if (v === undefined) return false;
        if (Array.isArray(v)) return JSON.stringify(cleanValues(v as string[])) !== JSON.stringify(stringList(stored));
        if (k === 'images') return JSON.stringify(this.checkCampaignImages(clientId, v as Record<string, unknown>)) !== JSON.stringify(imageMap(stored));
        if (k === 'brandCode') return (v || null) !== (stored ?? null);
        return typeof v === 'string' ? v.trim() !== stored : v !== stored;
      };
      const locked = (['name', 'brandCode', 'brandLabel', 'startMonth', 'states', 'subPrograms', 'images'] as const)
        .filter((k) => changed(k, existing[k]));
      if (locked.length > 0) {
        throw new BadRequestException(
          `This campaign has started — only its end month and the photo it can replace can change (tried to change: ${locked.join(', ')}).`,
        );
      }
    }

    let data: Prisma.VisibilityGuideCampaignUpdateManyMutationInput;
    if (dto.endNow) {
      if (!started) throw new BadRequestException('This campaign has not started yet — delete it instead of ending it.');
      // Keeps the CURRENT month (reps were already told; this month's captures are reviewed against it) and stops
      // from next month. started ⇒ startMonth <= current, so endMonth never precedes startMonth.
      data = { endMonth: current, ...replaceSlotData }; // audit item 5: both saved in one request
    } else if (started) {
      if (dto.endMonth === undefined) {
        data = { ...replaceSlotData };
      } else {
        if (!isGuideMonth(dto.endMonth)) throw new BadRequestException('Months must be YYYY-MM.');
        if (dto.endMonth < current) {
          throw new BadRequestException(
            `The end month can be ${formatGuideMonth(current)} at the earliest — use "End now" to stop it this month.`,
          );
        }
        data = { endMonth: dto.endMonth, ...replaceSlotData };
      }
    } else {
      const name = dto.name ?? existing.name;
      const brandLabel = dto.brandLabel ?? existing.brandLabel;
      const brandCode = dto.brandCode === undefined ? existing.brandCode : dto.brandCode || null;
      const startMonth = dto.startMonth ?? existing.startMonth;
      const endMonth = dto.endMonth ?? existing.endMonth;
      this.checkCampaignText(name, brandLabel, brandCode);
      this.checkFutureSpan(startMonth, endMonth, current);
      data = {
        name: name.trim(),
        brandLabel: brandLabel.trim(),
        brandCode,
        startMonth,
        endMonth,
        ...(dto.states !== undefined ? { states: cleanValues(dto.states) } : {}),
        ...(dto.subPrograms !== undefined ? { subPrograms: cleanValues(dto.subPrograms) } : {}),
        ...(dto.images !== undefined ? { images: this.checkCampaignImages(clientId, dto.images) } : {}),
        ...replaceSlotData,
      };
    }

    const row = await this.prisma.$transaction(async (tx) => {
      const upd = await tx.visibilityGuideCampaign.updateMany({
        where: { id, clientId, updatedAt: expected, archivedAt: null },
        data: { ...data, updatedById: user.sub },
      });
      if (upd.count === 0) throw new ConflictException(GUIDE_CONFLICT_MESSAGE);
      const c = await tx.visibilityGuideCampaign.findUniqueOrThrow({ where: { id } });
      await this.audit(tx, user, clientId, 'VISIBILITY_GUIDE_CAMPAIGN', id, 'UPDATE',
        this.campaignOut(existing, current), { ...this.campaignOut(c, current), ...(dto.endNow ? { endNow: true } : {}) },
        c.startMonth);
      return c;
    });
    this.invalidate(clientId);
    return this.campaignOut(row, current);
  }

  /** DELETE /campaigns/:id — only before it starts (afterwards: End now). */
  async deleteCampaign(user: JwtPayload, id: string): Promise<{ deleted: true; id: string }> {
    const clientId = await this.assertAccess(user);
    const current = this.currentMonth();
    const existing = await this.findCampaign(clientId, id);
    if (existing.startMonth <= current) {
      throw new BadRequestException('This campaign has started — use "End now" instead of deleting it.');
    }
    await this.prisma.$transaction(async (tx) => {
      const del = await tx.visibilityGuideCampaign.deleteMany({ where: { id, clientId } });
      if (del.count === 0) throw new ConflictException(GUIDE_CONFLICT_MESSAGE);
      await this.audit(tx, user, clientId, 'VISIBILITY_GUIDE_CAMPAIGN', id, 'DELETE',
        this.campaignOut(existing, current), null, existing.startMonth);
    });
    this.invalidate(clientId);
    return { deleted: true, id };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Media
  // ───────────────────────────────────────────────────────────────────────────

  /** POST /media — a guide reference image → `visibility-media/<client>/guide/<YYYY-MM>/<uuid>-guide.<ext>`. */
  async uploadImage(
    user: JwtPayload,
    file: Express.Multer.File,
  ): Promise<{ key: string; mimeType: string; fileSizeBytes: number }> {
    const clientId = await this.assertAccess(user);
    const up = await this.media.uploadMedia(user, file, { folder: 'guide' });
    await this.prisma.$transaction(async (tx) => {
      await this.audit(tx, user, clientId, 'VISIBILITY_GUIDE_IMAGE', up.key, 'CREATE', null,
        { key: up.key, mimeType: up.mimeType, fileSizeBytes: up.fileSizeBytes, originalName: file?.originalname ?? null },
        this.currentMonth());
    });
    return { key: up.key, mimeType: up.mimeType, fileSizeBytes: up.fileSizeBytes };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Outlet values / preview / history
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * In-scope (visibility universe) state / programme / sub-programme values with outlet counts, plus the
   * states no row of the version covers. `versionId` absent → the version in effect this month (none → every
   * state is unmapped).
   */
  async getOutletValues(user: JwtPayload, versionId?: string): Promise<GuideOutletValuesResult> {
    const clientId = await this.assertAccess(user);
    let version: { id: string; grid: Prisma.JsonValue } | null = null;
    if (versionId) {
      version = await this.findVersion(clientId, versionId);
    } else {
      const all = await this.prisma.visibilityGuideVersion.findMany({
        where: { clientId },
        select: { id: true, validFromMonth: true, grid: true },
      });
      version = pickGuideVersion(all, this.currentMonth());
    }

    const settings = await this.tenantSettings.getEffectiveSettings(clientId);
    // Two capture STREAMS (owner 2027-01-01): these are DISTINCT outlets, deliberately the combined (standing ∪ live
    // campaign) scope — the guide resolves for an outlet's state / programme in EITHER stream (the rep sees it on the
    // standing and on each campaign capture), so a campaign-only outlet's state needs a mapping too; counting per
    // stream would double-count an outlet in both. Same number as the report's `outletsInScope` for this month.
    const groups = await this.prisma.outlet.groupBy({
      by: ['state', 'programName', 'programCategory'],
      where: visibilityUniverseWhere(clientId, settings.visibilityConfig),
      _count: { _all: true },
    });

    const tally = (m: Map<string, number>, raw: string | null, n: number): boolean => {
      const v = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
      if (!v) return false;
      m.set(v, (m.get(v) ?? 0) + n);
      return true;
    };
    const states = new Map<string, number>();
    const programmes = new Map<string, number>();
    const subs = new Map<string, number>();
    const missing = { state: 0, subProgramme: 0 };
    for (const g of groups) {
      const n = g._count?._all ?? 0;
      if (!tally(states, g.state, n)) missing.state += n;
      tally(programmes, g.programName, n);
      if (!tally(subs, g.programCategory, n)) missing.subProgramme += n;
    }
    const list = (m: Map<string, number>): GuideValueCount[] =>
      [...m.entries()]
        .map(([value, outlets]) => ({ value, outlets }))
        .sort((a, b) => b.outlets - a.outlets || a.value.localeCompare(b.value));

    const grid = (version?.grid ?? {}) as Partial<VisibilityGuideGrid>;
    const mapped = new Set<string>();
    for (const row of Array.isArray(grid.stateRows) ? grid.stateRows : []) {
      for (const s of stringList(row?.outletStates)) mapped.add(normalizeGuideText(s));
    }
    const stateList = list(states);
    return {
      versionId: version?.id ?? null,
      states: stateList,
      programmes: list(programmes),
      subProgrammes: list(subs),
      unmappedStates: stateList.filter((s) => !mapped.has(normalizeGuideText(s.value))),
      missing,
    };
  }

  /** GET /preview — "Test an outlet": by outlet code, or by state + programme values. Works while disabled. */
  async preview(user: JwtPayload, q: GuidePreviewQueryDto): Promise<GuidePreviewResult> {
    const clientId = await this.assertAccess(user);
    const month = q.month ?? this.currentMonth();
    if (!isGuideMonth(month)) throw new BadRequestException('Month must be YYYY-MM.');

    let outlet: GuidePreviewResult['outlet'];
    if (q.outletCode?.trim()) {
      const code = q.outletCode.trim();
      const o = await this.prisma.outlet.findFirst({
        where: { clientId, outletCode: code, deletedAt: null },
        select: { id: true, outletCode: true, name: true, state: true, programName: true, programCategory: true },
      });
      if (!o) throw new NotFoundException(`No outlet with code "${code}".`);
      const settings = await this.tenantSettings.getEffectiveSettings(clientId);
      const inScope =
        (await this.prisma.outlet.count({
          where: {
            AND: [
              // Campaigns-on tenants: membership for the previewed month (switch off → the exact call of before).
              hasCampaignScopeConfig(settings.visibilityConfig)
                ? visibilityUniverseWhere(clientId, settings.visibilityConfig, { month })
                : visibilityUniverseWhere(clientId, settings.visibilityConfig),
              { id: o.id },
            ],
          },
        })) > 0;
      outlet = {
        outletCode: o.outletCode,
        name: o.name,
        state: o.state,
        programName: o.programName,
        programCategory: o.programCategory,
        inScope,
      };
    } else if (q.state?.trim() || q.subProgram?.trim()) {
      outlet = {
        outletCode: null,
        name: null,
        state: q.state ?? null,
        programName: q.programName ?? null,
        programCategory: q.subProgram ?? null,
        inScope: null,
      };
    } else {
      throw new BadRequestException('Give an outlet code, or a state and sub-programme, to test.');
    }

    const [guideRow, data, form] = await Promise.all([
      this.prisma.visibilityGuide.findUnique({ where: { clientId }, select: { enabled: true } }),
      loadGuideData(this.prisma, clientId),
      this.formPhotoFieldIds(clientId),
    ]);
    // The photos a rep at this outlet must take (no capture yet → storedValues {}), in form order.
    const photoFields = guidePhotoFields(
      form.schema,
      outletContextValues({ programCategory: outlet.programCategory, programName: outlet.programName }),
      {},
    );
    const resolution = resolveExpectedPosm(data.versions, data.campaigns, outlet, month, photoFields);
    return { guideEnabled: !!guideRow?.enabled, month, outlet, photoFields, resolution };
  }

  /** GET /history?page= — this client's guide audit rows, newest first (includes deleted versions/campaigns). */
  async history(user: JwtPayload, page = 1): Promise<GuideHistoryPage> {
    const clientId = await this.assertAccess(user);
    const p = Math.max(1, Math.floor(page || 1));
    const where: Prisma.AuditLogWhereInput = {
      entityType: { in: GUIDE_AUDIT_TYPES },
      metadata: { path: ['clientId'], equals: clientId },
    };
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * HISTORY_PAGE_SIZE,
        take: HISTORY_PAGE_SIZE,
        include: { actor: { select: { name: true } } },
      }),
      this.prisma.auditLog.count({ where }),
    ]);
    return {
      page: p,
      total,
      rows: rows.map((r) => {
        const meta = (r.metadata ?? {}) as Record<string, unknown>;
        return {
          id: r.id,
          at: r.createdAt.toISOString(),
          entityType: r.entityType as GuideAuditEntityType,
          entityId: r.entityId,
          action: r.action,
          actorName: r.actor?.name ?? null,
          role: typeof meta.role === 'string' ? meta.role : null,
          gifsyAssumed: meta.gifsyAssumed === true,
          month: typeof meta.month === 'string' ? meta.month : null,
          oldValue: r.oldValues ?? null,
          newValue: r.newValues ?? null,
        };
      }),
    };
  }
}
