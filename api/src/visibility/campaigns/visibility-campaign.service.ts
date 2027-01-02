/**
 * Visibility campaigns — campaign service (Lane B, Phase 2). Design: platform/docs/plans/VISIBILITY-CAMPAIGNS-DESIGN.md;
 * shapes + copy: ./campaigns.contract.ts (+ ./campaign-messages.ts for copy the contract does not carry yet).
 *
 * DORMANT: every method first runs `access(user)` — CLIENT_ADMIN of the tenant or a GIFSY_ADMIN ASSUMED into it, then
 * 403 CAMPAIGNS_OFF_MESSAGE unless visibility is enabled, in PHOTO_APPROVAL mode, AND `visibilityConfig.campaigns === true`
 * (checked fresh). A tenant without the switch (Bajaj) can never reach any write here.
 *
 * NO-OVERLAP RULE: an outlet may be in only ONE non-archived campaign whose membership months overlap. Every write that
 * can create an overlap (outlet confirm, date edit, End now, un-archive) runs in ONE transaction holding
 * `pg_advisory_xact_lock(hashtext('viscamp:' || clientId))` and re-checks under it. Name uniqueness and form publishing
 * take the same lock.
 *
 * Every write appends a VisibilityCampaignEvent AND an AuditLog row (entityType VisibilityCampaign) in its transaction.
 */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../../tenant/tenant.service';
import { TenantSettingsService, type VisibilityConfigSettings } from '../../tenant/tenant-settings.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { REPORTS_CLIENT_ID } from '../../common/report-recipients';
import { validateFormSchema } from '../visibility-form.helper';
import { isGuideMediaKey } from '../visibility-guide.resolve';
import {
  CAMPAIGNS_OFF_MESSAGE,
  CAMPAIGN_ARCHIVED_READ_ONLY_MESSAGE,
  CAMPAIGN_ARCHIVE_ONLY_BEFORE_START_MESSAGE,
  CAMPAIGN_AUDIT_ENTITY,
  CAMPAIGN_ENDED_READ_ONLY_MESSAGE,
  CAMPAIGN_END_BEFORE_START_MESSAGE,
  CAMPAIGN_END_NOW_ONLY_LIVE_MESSAGE,
  CAMPAIGN_EVENT_LABEL,
  CAMPAIGN_FORM_NO_DRAFT_MESSAGE,
  CAMPAIGN_INSTRUCTIONS_MAX,
  CAMPAIGN_INSTRUCTIONS_TOO_LONG_MESSAGE,
  CAMPAIGN_INVALID_MONTH_MESSAGE,
  CAMPAIGN_MAX_SAMPLE_IMAGES,
  CAMPAIGN_NAME_MAX,
  CAMPAIGN_NAME_REQUIRED_MESSAGE,
  CAMPAIGN_NAME_TOO_LONG_MESSAGE,
  CAMPAIGN_NOT_FOUND_MESSAGE,
  CAMPAIGN_PREVIEW_EXPIRED_MESSAGE,
  CAMPAIGN_PREVIEW_NOTHING_TO_ADD_MESSAGE,
  CAMPAIGN_START_LOCKED_MESSAGE,
  CAMPAIGN_STATUS_LABEL,
  CAMPAIGN_TOO_MANY_SAMPLE_IMAGES_MESSAGE,
  CLASH_LIST_LIMIT,
  campaignDateEditClashMessage,
  campaignMonthInPastMessage,
  currentIstMonth,
  deriveCampaignStatus,
  hasCampaignScopeConfig,
  isCampaignMonth,
  isCampaignsOn,
  monthRangesOverlap,
  shiftCampaignMonth,
  type ActorRef,
  type CampaignClash,
  type CampaignDto,
  type CampaignEventAction,
  type CampaignFormResponse,
  type CampaignHistoryResponse,
  type CampaignListResponse,
  type CampaignOutletListResponse,
  type CampaignStatus,
  type CreateCampaignRequest,
  type OutletConfirmResponse,
  type OutletFilterPreviewRequest,
  type OutletPreviewResponse,
  type OutletPreviewRow,
  type OutletRemoveResponse,
  type UpdateCampaignRequest,
} from './campaigns.contract';
import {
  CAMPAIGN_ASSUME_FIRST_MESSAGE,
  CAMPAIGN_REMOVE_OUTCOME_MESSAGE,
  type CampaignRemoveOutcome,
  CAMPAIGN_FILTER_NO_MATCH_MESSAGE,
  CAMPAIGN_FORM_DRAFT_UNCHANGED_MESSAGE,
  CAMPAIGN_NOT_ARCHIVED_MESSAGE,
  CAMPAIGN_REMOVE_NONE_SELECTED_MESSAGE,
  CAMPAIGN_ROLE_REFUSED_MESSAGE,
  CAMPAIGN_SAMPLE_IMAGE_INVALID_MESSAGE,
  CAMPAIGN_TENANT_FORM_MISSING_MESSAGE,
  campaignAlreadyEndsThisMonthMessage,
  campaignNameTakenMessage,
  campaignRemoveNotMembersMessage,
  campaignUnarchiveStartPassedMessage,
  campaignOutletsTooManyMatchMessage,
  CAMPAIGN_REMOVE_BODY_INVALID_MESSAGE,
  CAMPAIGN_FORM_SAMPLE_IMAGE_INVALID_MESSAGE,
  campaignRemoveMatchingChangedMessage,
  campaignRemoveMatchingTooManyMessage,
} from './campaign-messages';
import {
  CAMPAIGN_OUTLETS_MAX_ROWS,
  CAMPAIGN_PREVIEW_TTL_MS,
  CLASSIFY_OUTLET_SELECT,
  campaignFilterWhere,
  classifyOutletRows,
  codeKey,
  countStatuses,
  isAddable,
  parseOutletCodeUpload,
  publicRow,
  refusedRowsXlsx,
  type ClassifiedRow,
  type ClassifyOutlet,
  type OtherMembership,
  type OwnMembership,
  type RequestedOutletRow,
} from './campaign-outlets.logic';
import { seedCampaignFormFromTenant, tenantPublishedForm } from './campaign-form.helper';

type Db = Prisma.TransactionClient | PrismaService;
type CampaignRow = Prisma.VisibilityCampaignGetPayload<Record<string, never>>;

/** Postgres bind-parameter headroom for `in` lists. */
const IN_CHUNK = 5000;
/**
 * Writes that first take the tenant's campaign lock. A large outlet add / remove can hold that lock for up to 60 s, so
 * Prisma's default 5 s limit would fail a create or edit that was only waiting its turn (seen as a timeout in tests).
 */
const LOCKED_TX_OPTS = { timeout: 70_000, maxWait: 15_000 };

/** Current-month capture progress of a campaign (list screen). Not in the Phase 1 contract — an additive field. */
export interface CampaignProgress {
  month: string;
  /** Active memberships covering the current month. */
  outletsThisMonth: number;
  submitted: number;
  onHold: number;
  approved: number;
  rejected: number;
  changesRequested: number;
}
export type CampaignListItem = CampaignDto & { progress: CampaignProgress };

/** One removed outlet's outcome (lead rule 2026-12-31). */
export interface CampaignRemoveOutcomeRow {
  outletId: string;
  outletCode: string;
  outcome: CampaignRemoveOutcome;
  message: string;
}
/** OutletRemoveResponse + the third outcome count and the per-outlet outcomes (additive to the Phase 1 contract). */
export type CampaignRemoveResponse = OutletRemoveResponse & { endsAfterThisMonth: number; outcomes: CampaignRemoveOutcomeRow[] };

/** The auth-gated media path for a stored key (the same stream every visibility image uses). */
export function campaignMediaViewUrl(key: string): string {
  return `/v1/visibility/captures/media?key=${encodeURIComponent(key)}`;
}

/** Path of the refused-rows download for a preview. */
export function refusedDownloadPath(campaignId: string, previewId: string): string {
  return `/v1/visibility/campaigns/${encodeURIComponent(campaignId)}/outlets/preview/${encodeURIComponent(previewId)}/refused.xlsx`;
}

/** Deterministic JSON (sorted keys) — "is the draft the same as the published form?". */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
const chunks = <T>(xs: T[], n = IN_CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};
const maxMonth = (a: string, b: string) => (a > b ? a : b);
const minMonth = (a: string, b: string) => (a < b ? a : b);

@Injectable()
export class VisibilityCampaignService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantService,
    private readonly tenantSettings: TenantSettingsService,
  ) {}

  // ── Access ────────────────────────────────────────────────────────────────────

  /**
   * The caller's tenant + effective visibility config, or a refusal: CLIENT_ADMIN of a real tenant, or a GIFSY_ADMIN
   * assumed into one (un-assumed → 400 "open a client first"); everyone else 403. Then 403 CAMPAIGNS_OFF_MESSAGE unless
   * visibility is enabled + PHOTO_APPROVAL + `campaigns === true` (read fresh — the settings cache is busted first).
   */
  async access(
    user: JwtPayload,
    /**
     * READ-ONLY listing only (GET /campaigns — the report's Campaign filter): also allowed after a switch-off while the
     * tenant has recorded campaign periods, so past campaign months stay filterable. Every write stays switch-gated.
     */
    opts: { allowHistory?: boolean } = {},
  ): Promise<{ clientId: string; cfg: VisibilityConfigSettings }> {
    if (user.role === 'CLIENT_ADMIN') {
      if (!user.clientId || user.clientId === REPORTS_CLIENT_ID) throw new ForbiddenException(CAMPAIGN_ROLE_REFUSED_MESSAGE);
    } else if (user.role === 'GIFSY_ADMIN') {
      if (!user.assumed || !user.clientId || user.clientId === REPORTS_CLIENT_ID) {
        throw new BadRequestException(CAMPAIGN_ASSUME_FIRST_MESSAGE);
      }
    } else {
      throw new ForbiddenException(CAMPAIGN_ROLE_REFUSED_MESSAGE);
    }
    const clientId = user.clientId;
    if (!(await this.tenant.resolveVisibilityEnabled(clientId))) throw new ForbiddenException(CAMPAIGNS_OFF_MESSAGE);
    if ((await this.tenant.resolveVisibilityCaptureMode(clientId)) !== 'PHOTO_APPROVAL') {
      throw new ForbiddenException(CAMPAIGNS_OFF_MESSAGE);
    }
    this.tenantSettings.invalidate(clientId);
    const settings = await this.tenantSettings.getEffectiveSettings(clientId);
    const allowed =
      isCampaignsOn(settings.visibilityConfig) ||
      (opts.allowHistory === true && hasCampaignScopeConfig(settings.visibilityConfig));
    if (!allowed) throw new ForbiddenException(CAMPAIGNS_OFF_MESSAGE);
    return { clientId, cfg: settings.visibilityConfig };
  }

  /**
   * U7: what turning the switch on / off would affect — for the Gifsy config editor's confirm dialog. GIFSY_ADMIN
   * ASSUMED into the client only (the switch is theirs); answered whether the switch is on or off (it is read-only and
   * names no outlet). Live = not archived and covering the current IST month.
   */
  async switchSummary(
    user: JwtPayload,
  ): Promise<{ campaignsOn: boolean; liveCampaigns: number; liveOutlets: number; heldCaptures: number }> {
    if (user.role !== 'GIFSY_ADMIN') throw new ForbiddenException(CAMPAIGN_ROLE_REFUSED_MESSAGE);
    if (!user.assumed || !user.clientId || user.clientId === REPORTS_CLIENT_ID) {
      throw new BadRequestException(CAMPAIGN_ASSUME_FIRST_MESSAGE);
    }
    const clientId = user.clientId;
    const cur = currentIstMonth();
    this.tenantSettings.invalidate(clientId);
    const settings = await this.tenantSettings.getEffectiveSettings(clientId);
    const [liveCampaigns, liveOutlets, heldCaptures] = await Promise.all([
      this.prisma.visibilityCampaign.count({ where: { clientId, archivedAt: null, startMonth: { lte: cur }, endMonth: { gte: cur } } }),
      this.prisma.visibilityCampaignOutlet.count({
        where: {
          clientId,
          removedAt: null,
          fromMonth: { lte: cur },
          toMonth: { gte: cur },
          campaign: { archivedAt: null, startMonth: { lte: cur }, endMonth: { gte: cur } },
        },
      }),
      this.prisma.visibilityCapture.count({ where: { clientId, campaignId: { not: null }, status: 'SUBMITTED', holdAt: { not: null } } }),
    ]);
    return { campaignsOn: isCampaignsOn(settings.visibilityConfig), liveCampaigns, liveOutlets, heldCaptures };
  }

  // ── Shared internals ──────────────────────────────────────────────────────────

  private async lock(tx: Prisma.TransactionClient, clientId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('viscamp:' || ${clientId}::text))`;
  }

  private async loadCampaign(db: Db, clientId: string, id: string): Promise<CampaignRow> {
    const c = await db.visibilityCampaign.findFirst({ where: { id, clientId } });
    if (!c) throw new NotFoundException(CAMPAIGN_NOT_FOUND_MESSAGE);
    return c;
  }

  /** Archived / ended campaigns are read-only (their outlets, dates and form). */
  private assertEditable(c: CampaignRow, cur: string): CampaignStatus {
    const status = deriveCampaignStatus(c, cur);
    if (status === 'ARCHIVED') throw new BadRequestException(CAMPAIGN_ARCHIVED_READ_ONLY_MESSAGE);
    if (status === 'ENDED') throw new BadRequestException(CAMPAIGN_ENDED_READ_ONLY_MESSAGE);
    return status;
  }

  private async actors(db: Db, ids: Array<string | null | undefined>): Promise<Map<string, ActorRef>> {
    const uniq = [...new Set(ids.filter((x): x is string => !!x))];
    const map = new Map<string, ActorRef>();
    for (const part of chunks(uniq)) {
      const users = await db.user.findMany({ where: { id: { in: part } }, select: { id: true, name: true, role: true } });
      for (const u of users) map.set(u.id, { id: u.id, name: u.name ?? null, role: u.role ?? null });
    }
    return map;
  }

  private static actorOf(map: Map<string, ActorRef>, id: string | null | undefined, fallbackRole: string | null = null): ActorRef | null {
    if (!id) return null;
    return map.get(id) ?? { id, name: null, role: fallbackRole };
  }

  private async toDtos(db: Db, campaigns: CampaignRow[]): Promise<CampaignDto[]> {
    if (campaigns.length === 0) return [];
    const ids = campaigns.map((c) => c.id);
    const cur = currentIstMonth();
    const [counts, forms, actors] = await Promise.all([
      db.visibilityCampaignOutlet.groupBy({ by: ['campaignId'], where: { campaignId: { in: ids }, removedAt: null }, _count: { _all: true } }),
      db.visibilityCampaignForm.findMany({ where: { campaignId: { in: ids } }, select: { campaignId: true, publishedVersion: true } }),
      this.actors(db, campaigns.flatMap((c) => [c.createdById, c.updatedById])),
    ]);
    const countBy = new Map(counts.map((r) => [r.campaignId, r._count._all]));
    const formBy = new Map(forms.map((f) => [f.campaignId, f.publishedVersion]));
    return campaigns.map((c) => {
      const status = deriveCampaignStatus(c, cur);
      const keys = strings(c.sampleImageKeys);
      return {
        id: c.id,
        name: c.name,
        startMonth: c.startMonth,
        endMonth: c.endMonth,
        instructions: c.instructions ?? null,
        sampleImageKeys: keys,
        sampleImageUrls: keys.map(campaignMediaViewUrl),
        status,
        statusLabel: CAMPAIGN_STATUS_LABEL[status],
        archivedAt: c.archivedAt ? c.archivedAt.toISOString() : null,
        outletCount: countBy.get(c.id) ?? 0,
        formVersion: formBy.get(c.id) ?? null,
        createdAt: c.createdAt.toISOString(),
        createdBy: VisibilityCampaignService.actorOf(actors, c.createdById, c.createdByRole) as ActorRef,
        updatedAt: c.updatedAt.toISOString(),
        updatedBy: VisibilityCampaignService.actorOf(actors, c.updatedById),
      };
    });
  }

  private async toDto(db: Db, c: CampaignRow): Promise<CampaignDto> {
    return (await this.toDtos(db, [c]))[0];
  }

  /** Append the campaign history event + its global AuditLog row (same transaction as the change). */
  private async writeEvent(
    tx: Prisma.TransactionClient,
    user: JwtPayload,
    clientId: string,
    campaignId: string,
    action: CampaignEventAction,
    changes: Record<string, unknown>,
    outletCodes: string[] | null = null,
  ): Promise<void> {
    const ev = await tx.visibilityCampaignEvent.create({
      data: {
        clientId,
        campaignId,
        action,
        changes: changes as Prisma.InputJsonValue,
        outletCount: outletCodes ? outletCodes.length : null,
        outletCodes: outletCodes ? (outletCodes as Prisma.InputJsonValue) : Prisma.DbNull,
        actorUserId: user.sub,
        actorName: user.name ?? '',
        actorRole: user.role,
      },
    });
    await tx.auditLog.create({
      data: {
        action: action === 'CREATED' ? 'CREATE' : 'UPDATE',
        entityType: CAMPAIGN_AUDIT_ENTITY,
        entityId: campaignId,
        actorId: user.sub,
        metadata: {
          clientId,
          campaignEventId: ev.id,
          campaignAction: action,
          changes,
          outletCount: outletCodes ? outletCodes.length : null,
          // The full code list lives on the campaign event; the audit row keeps a bounded sample.
          outletCodesSample: outletCodes ? outletCodes.slice(0, 50) : null,
          actorRole: user.role,
          actorName: user.name ?? null,
        } as Prisma.InputJsonValue,
      },
    });
  }

  // ── Field validation ──────────────────────────────────────────────────────────

  private static checkName(raw: unknown): string {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) throw new BadRequestException(CAMPAIGN_NAME_REQUIRED_MESSAGE);
    if (name.length > CAMPAIGN_NAME_MAX) throw new BadRequestException(CAMPAIGN_NAME_TOO_LONG_MESSAGE);
    return name;
  }

  private static instructions(raw: unknown): string | null {
    if (raw === null || raw === undefined) return null;
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (s.length > CAMPAIGN_INSTRUCTIONS_MAX) throw new BadRequestException(CAMPAIGN_INSTRUCTIONS_TOO_LONG_MESSAGE);
    return s || null;
  }

  private static month(raw: unknown): string {
    if (!isCampaignMonth(raw)) throw new BadRequestException(CAMPAIGN_INVALID_MONTH_MESSAGE);
    return raw;
  }

  private static images(raw: unknown, clientId: string): string[] {
    if (raw === null || raw === undefined) return [];
    if (!Array.isArray(raw)) throw new BadRequestException(CAMPAIGN_SAMPLE_IMAGE_INVALID_MESSAGE);
    const keys = [...new Set(raw)];
    if (keys.length > CAMPAIGN_MAX_SAMPLE_IMAGES) throw new BadRequestException(CAMPAIGN_TOO_MANY_SAMPLE_IMAGES_MESSAGE);
    if (keys.some((k) => !isGuideMediaKey(k, clientId))) throw new BadRequestException(CAMPAIGN_SAMPLE_IMAGE_INVALID_MESSAGE);
    return keys as string[];
  }

  private async assertNameFree(tx: Prisma.TransactionClient, clientId: string, name: string, exceptId?: string): Promise<void> {
    const clash = await tx.visibilityCampaign.findFirst({
      where: { clientId, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    if (clash) throw new BadRequestException(campaignNameTakenMessage(name));
  }

  // ── Overlap ───────────────────────────────────────────────────────────────────

  /** Active memberships of OTHER non-archived campaigns of the tenant for these outlets. */
  private async otherMemberships(db: Db, clientId: string, campaignId: string, outletIds: string[]): Promise<Map<string, OtherMembership[]>> {
    const map = new Map<string, OtherMembership[]>();
    for (const part of chunks([...new Set(outletIds)])) {
      const rows = await db.visibilityCampaignOutlet.findMany({
        where: { clientId, outletId: { in: part }, removedAt: null, campaignId: { not: campaignId }, campaign: { archivedAt: null } },
        select: { outletId: true, campaignId: true, fromMonth: true, toMonth: true, campaign: { select: { name: true } } },
        orderBy: [{ fromMonth: 'asc' }],
      });
      for (const r of rows) {
        const list = map.get(r.outletId) ?? [];
        list.push({ outletId: r.outletId, campaignId: r.campaignId, campaignName: r.campaign.name, fromMonth: r.fromMonth, toMonth: r.toMonth });
        map.set(r.outletId, list);
      }
    }
    return map;
  }

  /**
   * Clashes the given (new) membership ranges of THIS campaign would cause. Sorted by outlet code; the caller lists the
   * first CLASH_LIST_LIMIT and the total.
   */
  private async clashesFor(
    db: Db,
    clientId: string,
    campaignId: string,
    ranges: Array<{ outletId: string; outletCode: string; fromMonth: string; toMonth: string }>,
  ): Promise<CampaignClash[]> {
    if (ranges.length === 0) return [];
    const others = await this.otherMemberships(db, clientId, campaignId, ranges.map((r) => r.outletId));
    const hits: CampaignClash[] = [];
    for (const r of ranges) {
      if (r.toMonth < r.fromMonth) continue;
      const o = (others.get(r.outletId) ?? []).find((m) => monthRangesOverlap(m.fromMonth, m.toMonth, r.fromMonth, r.toMonth));
      if (o) {
        hits.push({
          outletId: r.outletId,
          outletCode: r.outletCode,
          outletName: null,
          otherCampaignId: o.campaignId,
          otherCampaignName: o.campaignName,
          otherFromMonth: o.fromMonth,
          otherToMonth: o.toMonth,
          fromMonth: r.fromMonth,
          toMonth: r.toMonth,
        });
      }
    }
    if (hits.length) {
      const names = new Map<string, string>();
      for (const part of chunks(hits.map((h) => h.outletId))) {
        const os = await db.outlet.findMany({ where: { clientId, id: { in: part } }, select: { id: true, name: true } });
        for (const o of os) names.set(o.id, o.name);
      }
      for (const h of hits) h.outletName = names.get(h.outletId) ?? null;
    }
    return hits.sort((a, b) => a.outletCode.localeCompare(b.outletCode));
  }

  /**
   * 409 with the clash list under `details` — the ONLY key the global AllExceptionsFilter passes through to the
   * envelope (`{ success:false, error, details: { clashes, totalClashes } }`), so the screen can name every clash.
   */
  private static throwClashes(clashes: CampaignClash[]): never {
    throw new ConflictException({
      statusCode: 409,
      message: campaignDateEditClashMessage(clashes.length),
      details: { clashes: clashes.slice(0, CLASH_LIST_LIMIT), totalClashes: clashes.length },
    });
  }

  /**
   * Re-fit every ACTIVE membership of the campaign to new campaign months: a membership that started at the old start
   * moves with it (only possible before the start); one that ran to the old end runs to the new end; nothing may run
   * past the new end. A membership already ended early (outlet removed after a capture) keeps its own end — marked
   * EXPLICITLY by `endedEarlyAt` (audit S4): its toMonth may equal the old end month (taken out in the campaign's last
   * month), and without the marker an end-month extension would silently put the outlet back.
   */
  static refit(
    m: { fromMonth: string; toMonth: string; endedEarlyAt?: Date | null },
    old: { startMonth: string; endMonth: string },
    next: { startMonth: string; endMonth: string },
  ): { fromMonth: string; toMonth: string } {
    const fromMonth = m.fromMonth === old.startMonth ? next.startMonth : maxMonth(m.fromMonth, next.startMonth);
    const toMonth =
      m.toMonth === old.endMonth && !m.endedEarlyAt ? next.endMonth : minMonth(m.toMonth, next.endMonth);
    return { fromMonth, toMonth };
  }

  /** Apply new campaign months to its memberships under the lock; refuse WHOLE (409) on any clash. */
  private async applyMonths(
    tx: Prisma.TransactionClient,
    clientId: string,
    c: CampaignRow,
    next: { startMonth: string; endMonth: string },
  ): Promise<void> {
    const ms = await tx.visibilityCampaignOutlet.findMany({
      where: { campaignId: c.id, removedAt: null },
      select: { id: true, outletId: true, outletCode: true, fromMonth: true, toMonth: true, endedEarlyAt: true },
    });
    const planned = ms.map((m) => ({ ...m, ...VisibilityCampaignService.refit(m, c, next) }));
    const clashes = await this.clashesFor(tx, clientId, c.id, planned);
    if (clashes.length) VisibilityCampaignService.throwClashes(clashes);
    // Group identical updates (one statement per distinct new range).
    const groups = new Map<string, { fromMonth: string; toMonth: string; ids: string[] }>();
    planned.forEach((p, i) => {
      if (p.fromMonth === ms[i].fromMonth && p.toMonth === ms[i].toMonth) return;
      const k = `${p.fromMonth}|${p.toMonth}`;
      const g = groups.get(k) ?? { fromMonth: p.fromMonth, toMonth: p.toMonth, ids: [] };
      g.ids.push(p.id);
      groups.set(k, g);
    });
    for (const g of groups.values()) {
      for (const part of chunks(g.ids)) {
        await tx.visibilityCampaignOutlet.updateMany({ where: { id: { in: part } }, data: { fromMonth: g.fromMonth, toMonth: g.toMonth } });
      }
    }
  }

  // ── Campaign CRUD ─────────────────────────────────────────────────────────────

  async list(
    user: JwtPayload,
    q: { status?: CampaignStatus; q?: string; page?: number; limit?: number },
  ): Promise<Omit<CampaignListResponse, 'campaigns'> & { campaigns: CampaignListItem[] }> {
    // Read-only list: also after a switch-off with recorded campaign periods (the report's Campaign filter).
    const { clientId } = await this.access(user, { allowHistory: true });
    const cur = currentIstMonth();
    const page = Math.max(1, Math.floor(q.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.floor(q.limit ?? 20)));
    const where: Prisma.VisibilityCampaignWhereInput = { clientId };
    if (q.q?.trim()) where.name = { contains: q.q.trim(), mode: 'insensitive' };
    if (q.status === 'ARCHIVED') where.archivedAt = { not: null };
    else if (q.status === 'SCHEDULED') Object.assign(where, { archivedAt: null, startMonth: { gt: cur } });
    else if (q.status === 'ENDED') Object.assign(where, { archivedAt: null, endMonth: { lt: cur } });
    else if (q.status === 'LIVE') Object.assign(where, { archivedAt: null, startMonth: { lte: cur }, endMonth: { gte: cur } });
    const [total, rows] = await Promise.all([
      this.prisma.visibilityCampaign.count({ where }),
      this.prisma.visibilityCampaign.findMany({
        where,
        orderBy: [{ startMonth: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    const dtos = await this.toDtos(this.prisma, rows);
    const progress = await this.progress(clientId, rows.map((r) => r.id), cur);
    return {
      campaigns: dtos.map((d) => ({ ...d, progress: progress.get(d.id) ?? VisibilityCampaignService.emptyProgress(cur) })),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  private static emptyProgress(month: string): CampaignProgress {
    return { month, outletsThisMonth: 0, submitted: 0, onHold: 0, approved: 0, rejected: 0, changesRequested: 0 };
  }

  /** Current-month capture progress per campaign (captures stamped with the campaign, window of this month). */
  private async progress(clientId: string, ids: string[], cur: string): Promise<Map<string, CampaignProgress>> {
    const out = new Map<string, CampaignProgress>();
    if (ids.length === 0) return out;
    for (const id of ids) out.set(id, VisibilityCampaignService.emptyProgress(cur));
    const [members, caps, held] = await Promise.all([
      this.prisma.visibilityCampaignOutlet.groupBy({
        by: ['campaignId'],
        where: { campaignId: { in: ids }, removedAt: null, fromMonth: { lte: cur }, toMonth: { gte: cur } },
        _count: { _all: true },
      }),
      this.prisma.visibilityCapture.groupBy({
        by: ['campaignId', 'status'],
        where: { clientId, campaignId: { in: ids }, windowKey: { startsWith: `${cur}-` } },
        _count: { _all: true },
      }),
      this.prisma.visibilityCapture.groupBy({
        by: ['campaignId'],
        where: { clientId, campaignId: { in: ids }, windowKey: { startsWith: `${cur}-` }, status: 'SUBMITTED', holdAt: { not: null } },
        _count: { _all: true },
      }),
    ]);
    for (const m of members) out.get(m.campaignId)!.outletsThisMonth = m._count._all;
    for (const c of caps) {
      const p = c.campaignId ? out.get(c.campaignId) : undefined;
      if (!p) continue;
      if (c.status === 'SUBMITTED') p.submitted += c._count._all;
      else if (c.status === 'APPROVED') p.approved += c._count._all;
      else if (c.status === 'REJECTED') p.rejected += c._count._all;
      else if (c.status === 'CHANGES_REQUESTED') p.changesRequested += c._count._all;
    }
    for (const h of held) {
      const p = h.campaignId ? out.get(h.campaignId) : undefined;
      if (p) p.onHold = h._count._all;
    }
    return out;
  }

  async get(user: JwtPayload, id: string): Promise<{ campaign: CampaignDto }> {
    const { clientId } = await this.access(user);
    const c = await this.loadCampaign(this.prisma, clientId, id);
    return { campaign: await this.toDto(this.prisma, c) };
  }

  /** `dto` is Partial: the required fields are checked here with the contract's messages. */
  async create(user: JwtPayload, dto: Partial<CreateCampaignRequest>): Promise<{ campaign: CampaignDto }> {
    const { clientId } = await this.access(user);
    const cur = currentIstMonth();
    const name = VisibilityCampaignService.checkName(dto.name);
    const startMonth = VisibilityCampaignService.month(dto.startMonth);
    const endMonth = VisibilityCampaignService.month(dto.endMonth);
    if (startMonth < cur) throw new BadRequestException(campaignMonthInPastMessage(cur));
    if (endMonth < startMonth) throw new BadRequestException(CAMPAIGN_END_BEFORE_START_MESSAGE);
    const instructions = VisibilityCampaignService.instructions(dto.instructions);
    const sampleImageKeys = VisibilityCampaignService.images(dto.sampleImageKeys, clientId);

    const c = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, clientId);
      await this.assertNameFree(tx, clientId, name);
      const tenantForm = await tenantPublishedForm(tx, clientId);
      if (!tenantForm) throw new BadRequestException(CAMPAIGN_TENANT_FORM_MISSING_MESSAGE);
      const created = await tx.visibilityCampaign.create({
        data: {
          clientId,
          name,
          startMonth,
          endMonth,
          instructions,
          sampleImageKeys,
          createdById: user.sub,
          createdByRole: user.role,
          updatedById: user.sub,
        },
      });
      await seedCampaignFormFromTenant(tx, { clientId, campaignId: created.id, actorId: user.sub, tenantForm });
      await this.writeEvent(tx, user, clientId, created.id, 'CREATED', {
        name: { before: null, after: name },
        startMonth: { before: null, after: startMonth },
        endMonth: { before: null, after: endMonth },
        instructions: { before: null, after: instructions },
        sampleImageKeys: { before: null, after: sampleImageKeys },
      });
      await this.writeEvent(tx, user, clientId, created.id, 'FORM_PUBLISHED', {
        version: { before: null, after: 1 },
        copiedFromTenantVersion: tenantForm.version,
      });
      return created;
    }, LOCKED_TX_OPTS);
    return { campaign: await this.toDto(this.prisma, c) };
  }

  async update(user: JwtPayload, id: string, dto: UpdateCampaignRequest): Promise<{ campaign: CampaignDto }> {
    const { clientId } = await this.access(user);
    const c = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, clientId);
      const cur = currentIstMonth();
      const before = await this.loadCampaign(tx, clientId, id);
      const status = this.assertEditable(before, cur);

      const next = {
        name: before.name,
        startMonth: before.startMonth,
        endMonth: before.endMonth,
        instructions: before.instructions ?? null,
        sampleImageKeys: strings(before.sampleImageKeys),
      };
      if (dto.name !== undefined) next.name = VisibilityCampaignService.checkName(dto.name);
      if (dto.instructions !== undefined) next.instructions = VisibilityCampaignService.instructions(dto.instructions);
      if (dto.sampleImageKeys !== undefined) next.sampleImageKeys = VisibilityCampaignService.images(dto.sampleImageKeys, clientId);
      if (dto.startMonth !== undefined) {
        const m = VisibilityCampaignService.month(dto.startMonth);
        if (m !== before.startMonth) {
          if (status === 'LIVE') throw new BadRequestException(CAMPAIGN_START_LOCKED_MESSAGE);
          if (m < cur) throw new BadRequestException(campaignMonthInPastMessage(cur));
        }
        next.startMonth = m;
      }
      if (dto.endMonth !== undefined) {
        const m = VisibilityCampaignService.month(dto.endMonth);
        if (m !== before.endMonth && m < cur) throw new BadRequestException(campaignMonthInPastMessage(cur));
        next.endMonth = m;
      }
      if (next.endMonth < next.startMonth) throw new BadRequestException(CAMPAIGN_END_BEFORE_START_MESSAGE);

      const changes: Record<string, { before: unknown; after: unknown }> = {};
      const prev: Record<string, unknown> = {
        name: before.name,
        startMonth: before.startMonth,
        endMonth: before.endMonth,
        instructions: before.instructions ?? null,
        sampleImageKeys: strings(before.sampleImageKeys),
      };
      for (const [k, v] of Object.entries(next)) {
        if (stableJson(prev[k]) !== stableJson(v)) changes[k] = { before: prev[k], after: v };
      }
      if (Object.keys(changes).length === 0) return before;

      if (changes.name) await this.assertNameFree(tx, clientId, next.name, before.id);
      if (changes.startMonth || changes.endMonth) await this.applyMonths(tx, clientId, before, next);
      const updated = await tx.visibilityCampaign.update({
        where: { id: before.id },
        data: { ...next, sampleImageKeys: next.sampleImageKeys, updatedById: user.sub },
      });
      await this.writeEvent(tx, user, clientId, before.id, 'UPDATED', changes);
      return updated;
    }, LOCKED_TX_OPTS);
    return { campaign: await this.toDto(this.prisma, c) };
  }

  /** "End now" (owner decision): the end month becomes the CURRENT IST month — the campaign ends AFTER this month. */
  async endNow(user: JwtPayload, id: string): Promise<{ campaign: CampaignDto }> {
    const { clientId } = await this.access(user);
    const c = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, clientId);
      const cur = currentIstMonth();
      const before = await this.loadCampaign(tx, clientId, id);
      if (deriveCampaignStatus(before, cur) !== 'LIVE') throw new BadRequestException(CAMPAIGN_END_NOW_ONLY_LIVE_MESSAGE);
      if (before.endMonth === cur) throw new BadRequestException(campaignAlreadyEndsThisMonthMessage(cur));
      await this.applyMonths(tx, clientId, before, { startMonth: before.startMonth, endMonth: cur });
      const updated = await tx.visibilityCampaign.update({ where: { id: before.id }, data: { endMonth: cur, updatedById: user.sub } });
      await this.writeEvent(tx, user, clientId, before.id, 'ENDED', { endMonth: { before: before.endMonth, after: cur } });
      return updated;
    }, LOCKED_TX_OPTS);
    return { campaign: await this.toDto(this.prisma, c) };
  }

  async archive(user: JwtPayload, id: string): Promise<{ campaign: CampaignDto }> {
    const { clientId } = await this.access(user);
    const c = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, clientId);
      const cur = currentIstMonth();
      const before = await this.loadCampaign(tx, clientId, id);
      const status = deriveCampaignStatus(before, cur);
      if (status === 'ARCHIVED') throw new BadRequestException(CAMPAIGN_ARCHIVED_READ_ONLY_MESSAGE);
      if (status !== 'SCHEDULED') throw new BadRequestException(CAMPAIGN_ARCHIVE_ONLY_BEFORE_START_MESSAGE);
      const now = new Date();
      const updated = await tx.visibilityCampaign.update({ where: { id: before.id }, data: { archivedAt: now, updatedById: user.sub } });
      await this.writeEvent(tx, user, clientId, before.id, 'ARCHIVED', { archived: { before: false, after: true } });
      return updated;
    }, LOCKED_TX_OPTS);
    return { campaign: await this.toDto(this.prisma, c) };
  }

  async unarchive(user: JwtPayload, id: string): Promise<{ campaign: CampaignDto }> {
    const { clientId } = await this.access(user);
    const c = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, clientId);
      const cur = currentIstMonth();
      const before = await this.loadCampaign(tx, clientId, id);
      if (!before.archivedAt) throw new BadRequestException(CAMPAIGN_NOT_ARCHIVED_MESSAGE);
      if (before.startMonth < cur) throw new BadRequestException(campaignUnarchiveStartPassedMessage(before.startMonth));
      const ms = await tx.visibilityCampaignOutlet.findMany({
        where: { campaignId: before.id, removedAt: null },
        select: { outletId: true, outletCode: true, fromMonth: true, toMonth: true },
      });
      const clashes = await this.clashesFor(tx, clientId, before.id, ms);
      if (clashes.length) VisibilityCampaignService.throwClashes(clashes);
      const updated = await tx.visibilityCampaign.update({ where: { id: before.id }, data: { archivedAt: null, updatedById: user.sub } });
      await this.writeEvent(tx, user, clientId, before.id, 'UPDATED', { archived: { before: true, after: false } });
      return updated;
    }, LOCKED_TX_OPTS);
    return { campaign: await this.toDto(this.prisma, c) };
  }

  // ── Outlets: preview → confirm ────────────────────────────────────────────────

  /** Membership months an add writes: from max(start, current month) to the end. */
  private static addRange(c: CampaignRow, cur: string): { fromMonth: string; toMonth: string } {
    return { fromMonth: maxMonth(c.startMonth, cur), toMonth: c.endMonth };
  }

  /** Load everything classification needs, from `db` (the transaction at confirm). */
  private async classify(
    db: Db,
    clientId: string,
    cfg: VisibilityConfigSettings,
    c: CampaignRow,
    requested: RequestedOutletRow[],
    range: { fromMonth: string; toMonth: string },
  ): Promise<ClassifiedRow[]> {
    const variants = new Set<string>();
    for (const r of requested) {
      const t = (r.outletCode ?? '').trim();
      if (!t) continue;
      variants.add(t);
      variants.add(t.toUpperCase());
      variants.add(t.toLowerCase());
    }
    const outletsByCode = new Map<string, ClassifyOutlet>();
    for (const part of chunks([...variants])) {
      const os = await db.outlet.findMany({ where: { clientId, outletCode: { in: part } }, select: CLASSIFY_OUTLET_SELECT });
      for (const o of os as ClassifyOutlet[]) {
        const k = codeKey(o.outletCode);
        const had = outletsByCode.get(k);
        // A live outlet wins over a removed one with the same code; else the exact spelling wins.
        if (!had || (had.deletedAt && !o.deletedAt)) outletsByCode.set(k, o);
      }
    }
    const ids = [...new Set([...outletsByCode.values()].map((o) => o.id))];
    const own = await db.visibilityCampaignOutlet.findMany({
      where: { campaignId: c.id, removedAt: null },
      select: { id: true, outletId: true, fromMonth: true, toMonth: true },
    });
    const ownByOutlet = new Map<string, OwnMembership>(own.map((m) => [m.outletId, { id: m.id, fromMonth: m.fromMonth, toMonth: m.toMonth }]));
    const othersByOutlet = await this.otherMemberships(db, clientId, c.id, ids);
    return classifyOutletRows({ requested, outletsByCode, cfg, fromMonth: range.fromMonth, toMonth: range.toMonth, ownByOutlet, othersByOutlet });
  }

  async previewOutlets(
    user: JwtPayload,
    id: string,
    file: Express.Multer.File | undefined,
    filter: OutletFilterPreviewRequest | undefined,
  ): Promise<OutletPreviewResponse> {
    const { clientId, cfg } = await this.access(user);
    const cur = currentIstMonth();
    const c = await this.loadCampaign(this.prisma, clientId, id);
    this.assertEditable(c, cur);
    const range = VisibilityCampaignService.addRange(c, cur);

    let requested: RequestedOutletRow[];
    let kind: 'FILE' | 'FILTER';
    if (file) {
      if (!file.buffer?.length) throw new BadRequestException('The uploaded file is empty.');
      const parsed = parseOutletCodeUpload(file.buffer);
      if ('error' in parsed) throw new BadRequestException(parsed.error);
      requested = parsed.rows;
      kind = 'FILE';
    } else {
      const where = campaignFilterWhere(clientId, cfg, filter ?? {});
      const total = await this.prisma.outlet.count({ where });
      if (total === 0) throw new BadRequestException(CAMPAIGN_FILTER_NO_MATCH_MESSAGE);
      if (total > CAMPAIGN_OUTLETS_MAX_ROWS) throw new BadRequestException(campaignOutletsTooManyMatchMessage(total));
      const os = await this.prisma.outlet.findMany({ where, select: { outletCode: true }, orderBy: { outletCode: 'asc' } });
      requested = os.map((o) => ({ rowNumber: null, outletCode: o.outletCode }));
      kind = 'FILTER';
    }

    const rows = (await this.classify(this.prisma, clientId, cfg, c, requested, range)).map(publicRow);
    // Housekeeping: drop this campaign's expired, never-confirmed previews.
    await this.prisma.visibilityCampaignOutletPreview.deleteMany({
      where: { campaignId: c.id, status: 'PREVIEWED', createdAt: { lt: new Date(Date.now() - CAMPAIGN_PREVIEW_TTL_MS) } },
    });
    const preview = await this.prisma.visibilityCampaignOutletPreview.create({
      data: {
        clientId,
        campaignId: c.id,
        status: 'PREVIEWED',
        input: { kind, ...(kind === 'FILTER' ? { filter: filter ?? {} } : {}), rows: requested } as unknown as Prisma.InputJsonValue,
        rows: rows as unknown as Prisma.InputJsonValue,
        createdById: user.sub,
      },
    });
    const refusedCount = rows.filter((r) => !isAddable(r)).length;
    return {
      previewId: preview.id,
      fromMonth: range.fromMonth,
      toMonth: range.toMonth,
      rows,
      counts: countStatuses(rows),
      refusedDownloadUrl: refusedCount ? refusedDownloadPath(c.id, preview.id) : null,
    };
  }

  async confirmOutlets(user: JwtPayload, id: string, previewId: string): Promise<OutletConfirmResponse> {
    const { clientId, cfg } = await this.access(user);
    const result = await this.prisma.$transaction(
      async (tx) => {
        await this.lock(tx, clientId);
        const cur = currentIstMonth();
        const preview = await tx.visibilityCampaignOutletPreview.findFirst({ where: { id: previewId, clientId, campaignId: id } });
        if (!preview || preview.status !== 'PREVIEWED' || preview.createdAt.getTime() < Date.now() - CAMPAIGN_PREVIEW_TTL_MS) {
          throw new BadRequestException(CAMPAIGN_PREVIEW_EXPIRED_MESSAGE);
        }
        const c = await this.loadCampaign(tx, clientId, id);
        this.assertEditable(c, cur);
        const range = VisibilityCampaignService.addRange(c, cur);
        const input = preview.input as unknown as { rows?: RequestedOutletRow[] };
        const requested = Array.isArray(input?.rows) ? input.rows : [];
        // RE-VALIDATE everything under the lock (clashes the preview did not see are refused here).
        const rows = await this.classify(tx, clientId, cfg, c, requested, range);
        const addable = rows.filter(isAddable);
        if (addable.length === 0) throw new BadRequestException(CAMPAIGN_PREVIEW_NOTHING_TO_ADD_MESSAGE);

        const creates = addable.filter((r) => r.action?.kind === 'CREATE');
        const extends_ = addable.filter((r) => r.action?.kind === 'EXTEND');
        for (const part of chunks(creates, 1000)) {
          await tx.visibilityCampaignOutlet.createMany({
            data: part.map((r) => ({
              clientId,
              campaignId: c.id,
              outletId: r.outletId as string,
              outletCode: r.outletCode,
              fromMonth: range.fromMonth,
              toMonth: range.toMonth,
              addedById: user.sub,
            })),
          });
        }
        const extendIds = extends_.map((r) => (r.action as { membershipId: string }).membershipId);
        for (const part of chunks(extendIds)) {
          // Put back in (S4): the membership runs with the campaign again — the early-end marker is cleared.
          await tx.visibilityCampaignOutlet.updateMany({
            where: { id: { in: part }, campaignId: c.id },
            data: { toMonth: range.toMonth, endedEarlyAt: null, endedEarlyById: null },
          });
        }
        const refused = rows.filter((r) => !isAddable(r)).map(publicRow);
        const claimed = await tx.visibilityCampaignOutletPreview.updateMany({
          where: { id: preview.id, status: 'PREVIEWED' },
          data: { status: 'CONFIRMED', confirmedAt: new Date(), refusedRows: refused as unknown as Prisma.InputJsonValue },
        });
        if (claimed.count !== 1) throw new BadRequestException(CAMPAIGN_PREVIEW_EXPIRED_MESSAGE);
        await tx.visibilityCampaign.update({ where: { id: c.id }, data: { updatedById: user.sub } });
        await this.writeEvent(
          tx,
          user,
          clientId,
          c.id,
          'OUTLETS_ADDED',
          {
            fromMonth: range.fromMonth,
            toMonth: range.toMonth,
            added: addable.length,
            addedWithWarning: addable.filter((r) => r.status === 'NOT_CAPTURABLE_WARN').length,
            refused: refused.length,
            source: (preview.input as { kind?: string } | null)?.kind ?? null,
          },
          addable.map((r) => r.outletCode),
        );
        return { added: addable.length, refused, previewId: preview.id };
      },
      { timeout: 60_000, maxWait: 15_000 },
    );
    const c = await this.loadCampaign(this.prisma, clientId, id);
    return {
      added: result.added,
      refused: result.refused,
      refusedDownloadUrl: result.refused.length ? refusedDownloadPath(id, result.previewId) : null,
      campaign: await this.toDto(this.prisma, c),
    };
  }

  /** The refused rows of a preview (after confirm: the rows refused AT confirm) as .xlsx. */
  async refusedXlsx(user: JwtPayload, id: string, previewId: string): Promise<{ buffer: Buffer; filename: string }> {
    const { clientId } = await this.access(user);
    const c = await this.loadCampaign(this.prisma, clientId, id);
    const p = await this.prisma.visibilityCampaignOutletPreview.findFirst({ where: { id: previewId, clientId, campaignId: c.id } });
    if (!p) throw new NotFoundException(CAMPAIGN_PREVIEW_EXPIRED_MESSAGE);
    const rows: OutletPreviewRow[] =
      p.status === 'CONFIRMED'
        ? ((p.refusedRows ?? []) as unknown as OutletPreviewRow[])
        : ((p.rows ?? []) as unknown as OutletPreviewRow[]).filter((r) => !isAddable(r));
    if (rows.length === 0) throw new NotFoundException('There are no refused outlets in this preview.');
    const safeName = c.name.replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'campaign';
    return { buffer: refusedRowsXlsx(rows), filename: `${safeName}-refused-outlets.xlsx` };
  }

  // ── Outlets: list + remove ────────────────────────────────────────────────────

  /** The outlet search of the list (code or name, case-insensitive). */
  private static outletSearchWhere(q: string | undefined): Prisma.VisibilityCampaignOutletWhereInput {
    const text = q?.trim();
    if (!text) return {};
    return {
      OR: [
        { outletCode: { contains: text, mode: 'insensitive' } },
        { outlet: { name: { contains: text, mode: 'insensitive' } } },
      ],
    };
  }

  /**
   * Memberships Remove can act on (U3 "select all N matching"): active (not removed) and still running this month or
   * later, matching the list's search. ONE rule for the list's `removableTotal` and the remove itself.
   */
  static removableWhere(
    campaignId: string,
    clientId: string,
    cur: string,
    q: string | undefined,
  ): Prisma.VisibilityCampaignOutletWhereInput {
    return { campaignId, clientId, removedAt: null, toMonth: { gte: cur }, ...VisibilityCampaignService.outletSearchWhere(q) };
  }

  async listOutlets(
    user: JwtPayload,
    id: string,
    q: { q?: string; includeRemoved?: boolean; page?: number; limit?: number },
  ): Promise<CampaignOutletListResponse> {
    const { clientId } = await this.access(user);
    const c = await this.loadCampaign(this.prisma, clientId, id);
    const page = Math.max(1, Math.floor(q.page ?? 1));
    const limit = Math.min(200, Math.max(1, Math.floor(q.limit ?? 50)));
    const where: Prisma.VisibilityCampaignOutletWhereInput = {
      campaignId: c.id,
      clientId,
      ...(q.includeRemoved ? {} : { removedAt: null }),
      ...VisibilityCampaignService.outletSearchWhere(q.q),
    };
    const [total, removableTotal, rows] = await Promise.all([
      this.prisma.visibilityCampaignOutlet.count({ where }),
      // U3: how many "Remove all matching" would act on (same search; ignores includeRemoved).
      this.prisma.visibilityCampaignOutlet.count({
        where: VisibilityCampaignService.removableWhere(c.id, clientId, currentIstMonth(), q.q),
      }),
      this.prisma.visibilityCampaignOutlet.findMany({
        where,
        include: { outlet: { select: { name: true, state: true, zone: true } } },
        orderBy: [{ outletCode: 'asc' }, { addedAt: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    const actors = await this.actors(this.prisma, rows.flatMap((r) => [r.addedById, r.removedById]));
    return {
      outlets: rows.map((r) => ({
        membershipId: r.id,
        outletId: r.outletId,
        outletCode: r.outletCode,
        outletName: r.outlet?.name ?? null,
        state: r.outlet?.state ?? null,
        zone: r.outlet?.zone ?? null,
        fromMonth: r.fromMonth,
        toMonth: r.toMonth,
        addedAt: r.addedAt.toISOString(),
        addedBy: VisibilityCampaignService.actorOf(actors, r.addedById) as ActorRef,
        removedAt: r.removedAt ? r.removedAt.toISOString() : null,
        removedBy: VisibilityCampaignService.actorOf(actors, r.removedById),
      })),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      removableTotal,
    };
  }

  /**
   * Remove outlets (lead rule 2026-12-31), per outlet:
   *   1. a capture stamped with this campaign in the CURRENT IST month → toMonth = current month (stays this month,
   *      leaves from next month) — ENDS_AFTER_THIS_MONTH;
   *   2. else captures stamped with this campaign only in EARLIER months → toMonth = previous month — ENDED_LAST_MONTH;
   *   3. no capture at all → removedAt (soft remove) — REMOVED.
   * The outcome (+ a plain message) is returned per outlet and written to the campaign event. Every selected outlet must
   * currently be in the campaign, else nothing changes (explicit 400).
   */
  async removeOutlets(
    user: JwtPayload,
    id: string,
    body: string[] | { outletIds?: string[]; matching?: { q?: string } | null; expectedTotal?: number },
  ): Promise<CampaignRemoveResponse> {
    const { clientId } = await this.access(user);
    const req = Array.isArray(body) ? { outletIds: body } : (body ?? {});
    const byMatching = req.matching !== undefined && req.matching !== null;
    if (byMatching && (req.outletIds !== undefined || typeof req.expectedTotal !== 'number')) {
      throw new BadRequestException(CAMPAIGN_REMOVE_BODY_INVALID_MESSAGE);
    }
    const picked = [...new Set((req.outletIds ?? []).filter((x) => typeof x === 'string' && x))];
    if (!byMatching && picked.length === 0) throw new BadRequestException(CAMPAIGN_REMOVE_NONE_SELECTED_MESSAGE);
    const res = await this.prisma.$transaction(
      async (tx) => {
        await this.lock(tx, clientId);
        const cur = currentIstMonth();
        const c = await this.loadCampaign(tx, clientId, id);
        this.assertEditable(c, cur);
        // U3 "select all N matching": resolved HERE, under the lock, with the SAME rule the list's `removableTotal`
        // uses; the count the admin confirmed must still be the count now (else 409 — nothing removed).
        let ids = picked;
        if (byMatching) {
          const where = VisibilityCampaignService.removableWhere(c.id, clientId, cur, req.matching?.q);
          const total = await tx.visibilityCampaignOutlet.count({ where });
          if (total > CAMPAIGN_OUTLETS_MAX_ROWS) throw new BadRequestException(campaignRemoveMatchingTooManyMessage(total));
          if (total !== req.expectedTotal) {
            throw new ConflictException(campaignRemoveMatchingChangedMessage(total));
          }
          if (total === 0) throw new BadRequestException(CAMPAIGN_REMOVE_NONE_SELECTED_MESSAGE);
          const rows = await tx.visibilityCampaignOutlet.findMany({ where, select: { outletId: true } });
          ids = [...new Set(rows.map((r) => r.outletId))];
        }
        const members: Array<{ id: string; outletId: string; outletCode: string; fromMonth: string; toMonth: string }> = [];
        for (const part of chunks(ids)) {
          members.push(
            ...(await tx.visibilityCampaignOutlet.findMany({
              where: { campaignId: c.id, outletId: { in: part }, removedAt: null, toMonth: { gte: cur } },
              select: { id: true, outletId: true, outletCode: true, fromMonth: true, toMonth: true },
            })),
          );
        }
        if (members.length !== ids.length) throw new BadRequestException(campaignRemoveNotMembersMessage(ids.length - members.length));
        const capturedNow = new Set<string>();
        const capturedAny = new Set<string>();
        for (const part of chunks(ids)) {
          const caps = await tx.visibilityCapture.findMany({
            where: { clientId, campaignId: c.id, outletId: { in: part } },
            select: { outletId: true, windowKey: true },
          });
          for (const x of caps) {
            capturedAny.add(x.outletId);
            if (x.windowKey.startsWith(`${cur}-`)) capturedNow.add(x.outletId);
          }
        }
        const prev = shiftCampaignMonth(cur, -1);
        const keepIds: string[] = [];
        const endIds: string[] = [];
        const removeIds: string[] = [];
        const outcomes: CampaignRemoveOutcomeRow[] = [];
        for (const m of members) {
          let outcome: CampaignRemoveOutcome;
          if (capturedNow.has(m.outletId)) {
            outcome = 'ENDS_AFTER_THIS_MONTH';
            keepIds.push(m.id);
          } else if (capturedAny.has(m.outletId) && prev >= m.fromMonth) {
            outcome = 'ENDED_LAST_MONTH';
            endIds.push(m.id);
          } else {
            // No capture (a capture before the membership's first month cannot be this campaign's) → soft remove.
            outcome = 'REMOVED';
            removeIds.push(m.id);
          }
          outcomes.push({ outletId: m.outletId, outletCode: m.outletCode, outcome, message: CAMPAIGN_REMOVE_OUTCOME_MESSAGE[outcome] });
        }
        const now = new Date();
        // S4: both early ends are MARKED (endedEarlyAt/By) so a later end-month change never extends them again.
        for (const part of chunks(keepIds)) {
          await tx.visibilityCampaignOutlet.updateMany({
            where: { id: { in: part } },
            data: { toMonth: cur, endedEarlyAt: now, endedEarlyById: user.sub },
          });
        }
        for (const part of chunks(endIds)) {
          await tx.visibilityCampaignOutlet.updateMany({
            where: { id: { in: part } },
            data: { toMonth: prev, endedEarlyAt: now, endedEarlyById: user.sub },
          });
        }
        for (const part of chunks(removeIds)) {
          await tx.visibilityCampaignOutlet.updateMany({ where: { id: { in: part } }, data: { removedAt: now, removedById: user.sub } });
        }
        outcomes.sort((a, b) => a.outletCode.localeCompare(b.outletCode));
        await tx.visibilityCampaign.update({ where: { id: c.id }, data: { updatedById: user.sub } });
        await this.writeEvent(
          tx,
          user,
          clientId,
          c.id,
          'OUTLETS_REMOVED',
          {
            removed: removeIds.length,
            endedAtPreviousMonth: endIds.length,
            endsAfterThisMonth: keepIds.length,
            previousMonth: prev,
            currentMonth: cur,
            // How the outlets were chosen (U3): the rows picked, or every removable outlet matching the search.
            selection: byMatching ? { kind: 'ALL_MATCHING', q: req.matching?.q?.trim() || null } : { kind: 'SELECTED' },
            // Per-outlet outcome + plain message (bounded; the codes are on the event's outletCodes).
            outcomes: outcomes.slice(0, 500).map((o) => ({ outletCode: o.outletCode, outcome: o.outcome, message: o.message })),
          },
          outcomes.map((o) => o.outletCode),
        );
        return { removed: removeIds.length, endedAtPreviousMonth: endIds.length, endsAfterThisMonth: keepIds.length, outcomes };
      },
      { timeout: 60_000, maxWait: 15_000 },
    );
    const c = await this.loadCampaign(this.prisma, clientId, id);
    return { ...res, campaign: await this.toDto(this.prisma, c) };
  }

  // ── History ───────────────────────────────────────────────────────────────────

  async history(user: JwtPayload, id: string): Promise<CampaignHistoryResponse> {
    const { clientId } = await this.access(user);
    const c = await this.loadCampaign(this.prisma, clientId, id);
    const evs = await this.prisma.visibilityCampaignEvent.findMany({
      where: { campaignId: c.id, clientId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return {
      events: evs.map((e) => ({
        id: e.id,
        action: e.action as CampaignEventAction,
        actionLabel: CAMPAIGN_EVENT_LABEL[e.action as CampaignEventAction] ?? e.action,
        changes: (e.changes ?? {}) as Record<string, unknown>,
        outletCount: e.outletCount ?? null,
        outletCodes: e.outletCodes ? strings(e.outletCodes) : null,
        actor: { id: e.actorUserId, name: e.actorName, role: e.actorRole },
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }

  // ── Campaign photo form ───────────────────────────────────────────────────────

  private async formResponse(db: Db, clientId: string, campaignId: string): Promise<CampaignFormResponse> {
    const form = await db.visibilityCampaignForm.findUnique({ where: { campaignId } });
    if (!form || form.clientId !== clientId) return { campaignId, published: null, draft: null, copiedFromTenantVersion: null };
    const snap =
      form.publishedVersion != null
        ? await db.visibilityCampaignFormVersion.findUnique({ where: { campaignId_version: { campaignId, version: form.publishedVersion } } })
        : null;
    const actors = await this.actors(db, [form.updatedById, snap?.publishedById]);
    return {
      campaignId,
      published: snap
        ? {
            formSchema: snap.formSchema as Record<string, unknown>,
            version: snap.version,
            publishedAt: snap.publishedAt.toISOString(),
            publishedBy: VisibilityCampaignService.actorOf(actors, snap.publishedById),
          }
        : null,
      draft:
        form.draftSchema != null
          ? {
              formSchema: form.draftSchema as Record<string, unknown>,
              savedAt: form.updatedAt.toISOString(),
              savedBy: VisibilityCampaignService.actorOf(actors, form.updatedById),
            }
          : null,
      copiedFromTenantVersion: form.copiedFromTenantVersion ?? null,
    };
  }

  /**
   * The campaign form (draft + published). Every campaign gets its form at create; a campaign without one (defensive —
   * e.g. created by a data fix) gets the tenant's current published form copied into its DRAFT on first read (contract).
   */
  async getForm(user: JwtPayload, id: string): Promise<CampaignFormResponse> {
    const { clientId } = await this.access(user);
    const c = await this.loadCampaign(this.prisma, clientId, id);
    const has = await this.prisma.visibilityCampaignForm.findUnique({ where: { campaignId: c.id }, select: { id: true } });
    if (!has) {
      const tenantForm = await tenantPublishedForm(this.prisma, clientId);
      if (tenantForm) {
        // S10: the copy is a write — recorded (campaign event + AuditLog) in the same transaction, only when THIS call
        // actually created the row (a concurrent first read that lost the race writes nothing).
        await this.prisma.$transaction(async (tx) => {
          const made = await tx.visibilityCampaignForm.createMany({
            data: [
              {
                clientId,
                campaignId: c.id,
                draftSchema: tenantForm.formSchema as Prisma.InputJsonValue,
                copiedFromTenantVersion: tenantForm.version,
                updatedById: user.sub,
              },
            ],
            skipDuplicates: true,
          });
          if (made.count > 0) {
            await this.writeEvent(tx, user, clientId, c.id, 'FORM_COPIED', { copiedFromTenantVersion: tenantForm.version, into: 'draft' });
          }
        });
      }
    }
    return this.formResponse(this.prisma, clientId, c.id);
  }

  /**
   * S12: every photo field's `sampleImageKey` on a CAMPAIGN form must be one of this client's reference (guide) images —
   * what the campaign form builder uploads (POST /campaigns/sample-images → the guide folder). A sample key is shown to
   * every rep of the tenant (the media check whitelists it), so any other key (e.g. another rep's capture photo) is
   * refused. Keys copied from the client's own photo form (seeded from the tenant form, set by a Gifsy admin) stay valid.
   */
  private async assertCampaignFormSampleKeys(db: Db, clientId: string, formSchema: Record<string, unknown>): Promise<void> {
    const fields = Array.isArray((formSchema as { fields?: unknown }).fields)
      ? ((formSchema as { fields: Array<Record<string, unknown>> }).fields ?? [])
      : [];
    const keys = [...new Set(fields.map((f) => f?.sampleImageKey).filter((k): k is string => typeof k === 'string' && k !== ''))];
    const other = keys.filter((k) => !isGuideMediaKey(k, clientId));
    if (other.length === 0) return;
    const tenantKeys = new Set<string>();
    const [form, versions] = await Promise.all([
      db.visibilityForm.findUnique({ where: { clientId }, select: { formSchema: true } }),
      db.visibilityFormVersion.findMany({ where: { clientId }, select: { formSchema: true } }),
    ]);
    for (const s of [form?.formSchema, ...versions.map((v) => v.formSchema)]) {
      const fs = (s as { fields?: Array<{ sampleImageKey?: unknown }> } | null | undefined)?.fields ?? [];
      for (const f of Array.isArray(fs) ? fs : []) if (typeof f?.sampleImageKey === 'string') tenantKeys.add(f.sampleImageKey);
    }
    if (other.some((k) => !tenantKeys.has(k))) throw new BadRequestException(CAMPAIGN_FORM_SAMPLE_IMAGE_INVALID_MESSAGE);
  }

  async saveFormDraft(user: JwtPayload, id: string, formSchema: Record<string, unknown>): Promise<CampaignFormResponse> {
    const { clientId } = await this.access(user);
    const c = await this.loadCampaign(this.prisma, clientId, id);
    this.assertEditable(c, currentIstMonth());
    // The SAME validation (and message) as the tenant form (VisibilityAdminService.upsertForm).
    const errors = validateFormSchema(formSchema);
    if (errors.length > 0) throw new BadRequestException(`Form validation failed: ${errors.join(' | ')}`);
    await this.assertCampaignFormSampleKeys(this.prisma, clientId, formSchema);
    const schemaJson = formSchema as Prisma.InputJsonValue;
    await this.prisma.$transaction(async (tx) => {
      await tx.visibilityCampaignForm.upsert({
        where: { campaignId: c.id },
        update: { draftSchema: schemaJson, updatedById: user.sub },
        create: { clientId, campaignId: c.id, draftSchema: schemaJson, updatedById: user.sub },
      });
      // S10: the draft save is recorded (campaign history + AuditLog), like every other campaign write.
      const fieldCount = Array.isArray((formSchema as { fields?: unknown }).fields)
        ? (formSchema as { fields: unknown[] }).fields.length
        : 0;
      await this.writeEvent(tx, user, clientId, c.id, 'FORM_DRAFT_SAVED', { fieldCount });
    });
    return this.formResponse(this.prisma, clientId, c.id);
  }

  async publishForm(user: JwtPayload, id: string): Promise<CampaignFormResponse> {
    const { clientId } = await this.access(user);
    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx, clientId);
      const c = await this.loadCampaign(tx, clientId, id);
      this.assertEditable(c, currentIstMonth());
      const form = await tx.visibilityCampaignForm.findUnique({ where: { campaignId: c.id } });
      if (!form || form.draftSchema == null) throw new BadRequestException(CAMPAIGN_FORM_NO_DRAFT_MESSAGE);
      const errors = validateFormSchema(form.draftSchema);
      if (errors.length > 0) throw new BadRequestException(`Form validation failed: ${errors.join(' | ')}`);
      await this.assertCampaignFormSampleKeys(tx, clientId, form.draftSchema as Record<string, unknown>);
      if (form.publishedVersion != null) {
        const cur = await tx.visibilityCampaignFormVersion.findUnique({
          where: { campaignId_version: { campaignId: c.id, version: form.publishedVersion } },
          select: { formSchema: true },
        });
        if (cur && stableJson(cur.formSchema) === stableJson(form.draftSchema)) {
          throw new BadRequestException(CAMPAIGN_FORM_DRAFT_UNCHANGED_MESSAGE);
        }
      }
      const agg = await tx.visibilityCampaignFormVersion.aggregate({ where: { campaignId: c.id }, _max: { version: true } });
      const version = (agg._max.version ?? 0) + 1;
      await tx.visibilityCampaignFormVersion.create({
        data: { clientId, campaignId: c.id, version, formSchema: form.draftSchema as Prisma.InputJsonValue, publishedById: user.sub },
      });
      await tx.visibilityCampaignForm.update({ where: { id: form.id }, data: { publishedVersion: version } });
      await this.writeEvent(tx, user, clientId, c.id, 'FORM_PUBLISHED', { version: { before: form.publishedVersion ?? null, after: version } });
    }, LOCKED_TX_OPTS);
    return this.formResponse(this.prisma, clientId, id);
  }
}
