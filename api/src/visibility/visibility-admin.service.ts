import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import {
  TenantSettingsService,
  VisibilityConfigSettings,
} from '../tenant/tenant-settings.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { validateFormSchema } from './visibility-form.helper';
import { SetVisibilityConfigDto, ScopeOutletsQueryDto } from './dto/visibility-admin.dto';
import { resolveVisibilityProgramLists, visibilityUniverseBase, withVisibilityProgramWhere } from './visibility-scope.helper';
import { resolveSalesPhotoViewLevels, tenantSalesLevels } from './visibility-photo-levels';
import {
  CAMPAIGNS_AUDIT_KEY,
  CAMPAIGNS_FREQUENCY_LOCKED_MESSAGE,
  CAMPAIGNS_HISTORY_FREQUENCY_LOCKED_MESSAGE,
  CAMPAIGNS_NEED_FREQUENCY_ONE_MESSAGE,
  CAMPAIGNS_REQUIRED_FREQUENCY,
  CAMPAIGNS_SWITCH_OWNER_ONLY_MESSAGE,
  campaignPeriodsOf,
  currentIstMonth,
  hasCampaignScopeConfig,
  isCampaignMonth,
  isCampaignsOn,
  nextCampaignPeriods,
  parseCampaignPeriods,
} from './campaigns/campaigns.contract';
import { istMonthKey } from '../common/ist-date';

/**
 * VisibilityAdminService — GIFSY_ADMIN authoring for the Visibility (POSM) feature:
 *   • config (outlet scope / monthly frequency / allowed sales levels / geo-fence),
 *     stored in `program_settings` under the `visibilityConfig` key (the same store
 *     the Gifsy Settings panel uses), and
 *   • the versioned capture FORM (VisibilityForm + append-only VisibilityFormVersion),
 *     mirroring the Scheme enrollment-form versioning.
 *
 * Every method is gated on the per-tenant master switch `visibilityEnabled`; the write
 * methods additionally require capture-mode PHOTO_APPROVAL (the AMOUNT_UPLOAD Excel path
 * is a different, untouched surface). Config/form are singular per tenant (D17).
 */
@Injectable()
export class VisibilityAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantService,
    private readonly tenantSettings: TenantSettingsService,
  ) {}

  // ── Gates ───────────────────────────────────────────────────────────────────

  /** Master switch — every visibility method 403s when the tenant is OFF (fail-closed). */
  private async assertEnabled(clientId: string): Promise<void> {
    if (!(await this.tenant.resolveVisibilityEnabled(clientId))) {
      throw new ForbiddenException('Visibility is not enabled for this tenant.');
    }
  }

  /** Writes only apply in PHOTO_APPROVAL mode (the AMOUNT_UPLOAD path is separate). */
  private async assertPhotoMode(clientId: string): Promise<void> {
    const mode = await this.tenant.resolveVisibilityCaptureMode(clientId);
    if (mode !== 'PHOTO_APPROVAL') {
      throw new ForbiddenException(
        'Visibility photo-approval mode is not active for this tenant.',
      );
    }
  }

  // ── Config (settings-backed) ─────────────────────────────────────────────────

  /** The tenant's effective visibility config (typed + validated by the settings reader). */
  /** The tenant's real sales levels — the only codes the config editor offers for salesPhotoViewLevels. */
  async listSalesLevels(clientId: string): Promise<{ levels: Array<{ code: string; name: string }> }> {
    await this.assertEnabled(clientId);
    return { levels: await tenantSalesLevels(this.prisma, clientId) };
  }

  async getConfig(clientId: string): Promise<VisibilityConfigSettings> {
    await this.assertEnabled(clientId);
    const settings = await this.tenantSettings.getEffectiveSettings(clientId);
    return settings.visibilityConfig;
  }

  /**
   * Write the WHOLE visibilityConfig block (REPLACE-WHOLE nested key — the settings
   * overlay rebuilds the complete config from a partial/malformed value, so the writer
   * must always send the full object; the DTO enforces every field is present). Mirrors
   * AdminCoreService.upsertSetting: upsert the program_settings row, audit it, and bust
   * the typed-settings cache so the new config is visible immediately. Returns the
   * re-read effective config (normalized by the overlay).
   */
  async setConfig(
    user: JwtPayload,
    dto: SetVisibilityConfigDto,
  ): Promise<{ visibilityConfig: VisibilityConfigSettings }> {
    const clientId = user.clientId;
    await this.assertEnabled(clientId);
    await this.assertPhotoMode(clientId);

    // APPLIES-TO (plan §4): programs / subPrograms — an ABSENT key carries over the stored list (a
    // stale editor tab must never wipe it); a present key is validated + canonicalised (400 on an
    // unknown value). They are written ONLY when non-empty (the settings overlay defaults an absent
    // key to [] = all), so a tenant that never sets them stores exactly the pre-scope JSON.
    // Fresh read (cache busted) so the carry-over never copies a ≤5-min-stale list from another instance.
    this.tenantSettings.invalidate(clientId);
    const current = await this.tenantSettings.getEffectiveSettings(clientId);
    const lists = await resolveVisibilityProgramLists(
      this.prisma,
      clientId,
      current,
      { programs: dto.programs, subPrograms: dto.subPrograms },
      current.visibilityConfig,
    );

    // Sales photo view levels (tenant-scoped): ABSENT → carry the stored list; present → validated against the tenant's
    // real sales levels (case-insensitive, stored spelling; unknown → 400). Stored only when non-empty, so a tenant that
    // never turns it on keeps exactly today's JSON.
    const photoLevels =
      dto.salesPhotoViewLevels === undefined || dto.salesPhotoViewLevels === null
        ? [...(current.visibilityConfig.salesPhotoViewLevels ?? [])]
        : await resolveSalesPhotoViewLevels(this.prisma, clientId, dto.salesPhotoViewLevels);

    // Approve-override (tenant-scoped): ABSENT → carry the stored value (a stale editor never flips it); present →
    // as sent. Stored ONLY when true, so a tenant that never turns it on keeps exactly today's JSON.
    const overrideBefore = current.visibilityConfig.allowApproveOverride === true;
    const allowApproveOverride =
      dto.allowApproveOverride === undefined || dto.allowApproveOverride === null
        ? overrideBefore
        : dto.allowApproveOverride === true;
    // Audit #4: the approve-override switch (a money-path control — an override counts the visibility for payout) is
    // OWNER-ONLY. A GIFSY_STAFF (or any non-owner) may save the rest of the config, and may send the switch UNCHANGED,
    // but a change → 403, nothing written.
    const overrideChanged = allowApproveOverride !== overrideBefore;
    if (overrideChanged && user.role !== 'GIFSY_ADMIN') {
      throw new ForbiddenException(
        'Only a Gifsy Admin can turn "Allow reviewers to approve a rejected photo (override)" on or off. Nothing was changed.',
      );
    }

    // Approve-override GRACE (tenant-scoped, owner 2027-01-01): same shape as the switch — ABSENT → carry the stored
    // value; present → as sent (DTO: integer 0–10). OWNER-ONLY to change (it widens the same money-path control) with a
    // dedicated audit row. Stored ONLY when > 0, so a tenant that never sets it keeps exactly today's JSON.
    const graceBefore = current.visibilityConfig.overrideGraceDays ?? 0;
    const overrideGraceDays =
      dto.overrideGraceDays === undefined || dto.overrideGraceDays === null ? graceBefore : dto.overrideGraceDays;
    const graceChanged = overrideGraceDays !== graceBefore;
    if (graceChanged && user.role !== 'GIFSY_ADMIN') {
      throw new ForbiddenException(
        'Only a Gifsy Admin can change "Override grace period (days after the window closes)". Nothing was changed.',
      );
    }

    // Visibility campaigns (VISIBILITY-CAMPAIGNS-DESIGN.md — per-tenant switch, dormant by default): EXACTLY the
    // approve-override pattern — ABSENT → carry the stored value; stored ONLY when true; a change is GIFSY_ADMIN-only
    // with its own audit row. Plus the frequency lock: turning ON needs frequencyPerMonth 1, and while ON the frequency
    // cannot move away from 1. A tenant that never turns it on (Bajaj) takes none of these branches → same JSON as today.
    const campaignsBefore = isCampaignsOn(current.visibilityConfig);
    const campaigns =
      dto.campaigns === undefined || dto.campaigns === null ? campaignsBefore : dto.campaigns === true;
    const campaignsChanged = campaigns !== campaignsBefore;
    if (campaignsChanged && user.role !== 'GIFSY_ADMIN') {
      throw new ForbiddenException(CAMPAIGNS_SWITCH_OWNER_ONLY_MESSAGE);
    }
    if (campaigns && dto.frequencyPerMonth !== CAMPAIGNS_REQUIRED_FREQUENCY) {
      throw new BadRequestException(
        campaignsBefore ? CAMPAIGNS_FREQUENCY_LOCKED_MESSAGE : CAMPAIGNS_NEED_FREQUENCY_ONE_MESSAGE,
      );
    }
    // Owner 2027-01-02: the one-capture-per-month rule holds for a tenant that EVER ran campaigns (the lasting marker),
    // also after a switch-off — its campaign months' window keys stay valid for review and reports.
    if (!campaigns && hasCampaignScopeConfig(current.visibilityConfig) && dto.frequencyPerMonth !== CAMPAIGNS_REQUIRED_FREQUENCY) {
      throw new BadRequestException(CAMPAIGNS_HISTORY_FREQUENCY_LOCKED_MESSAGE);
    }
    // Owner decision 2027-01-01: the months campaigns ran, as periods — SERVER-OWNED (never from the request). A switch
    // change appends / reopens / closes a period at the current IST month (nextCampaignPeriods); otherwise carried
    // unchanged. A legacy `campaignsFromMonth` (unreleased build) is migrated into the periods here and no longer stored.
    // A tenant that never switches on (Bajaj) never gets the key.
    const curMonth = currentIstMonth();
    let periodsBefore = campaignPeriodsOf(current.visibilityConfig);
    // S3 (2027-01-02): a tenant switched ON before periods existed (switch on, no period recorded) is seeded with ONE open
    // period from its FIRST switch-on month — so the campaign rule is never applied to a month before it. Source order:
    // the earliest switch-on audit row (metadata.key 'visibilityConfig.campaigns', after true; IST month) → the legacy
    // campaignsFromMonth → the current IST month.
    let seededFrom: 'AUDIT_LOG' | 'CAMPAIGNS_FROM_MONTH' | 'CURRENT_MONTH' | null = null;
    if (campaignsBefore && parseCampaignPeriods(current.visibilityConfig.campaignPeriods).length === 0) {
      const seed = await this.firstSwitchOnMonth(clientId, current.visibilityConfig.campaignsFromMonth, curMonth);
      periodsBefore = [{ fromMonth: seed.month, toMonth: null }];
      seededFrom = seed.source;
    }
    // S2 (2027-01-02): switching OFF never loses history — when a campaign capture already exists in the switch-off month
    // it is kept as a campaign month (the open period closes at THIS month, not the previous one; a period opened this
    // month stays as { fromMonth: M, toMonth: M }). No campaign capture this month → closed at the previous month / a
    // same-month period dropped, as before. Counted only on an on → off write.
    const keepCurrentMonth =
      campaignsBefore && !campaigns
        ? (await this.prisma.visibilityCapture.count({
            where: { clientId, campaignId: { not: null }, windowKey: { startsWith: `${curMonth}-` } },
          })) > 0
        : false;
    const campaignPeriods = nextCampaignPeriods(periodsBefore, campaignsBefore, campaigns, curMonth, keepCurrentMonth);
    // A: the LASTING marker (owner 2027-01-02) — set the first time the switch turns on, kept forever (also whenever
    // periods exist), never from the request. Bajaj (never on, no periods) → never set.
    const campaignHistory =
      campaigns || campaignsBefore || current.visibilityConfig.campaignHistory === true || campaignPeriods.length > 0;

    const value: Prisma.InputJsonValue = {
      outletScope: dto.outletScope,
      frequencyPerMonth: dto.frequencyPerMonth,
      allowedSalesLevels: dto.allowedSalesLevels,
      geoFence: { enabled: dto.geoFence.enabled, radiusMeters: dto.geoFence.radiusMeters },
      ...(lists.programs.length ? { programs: lists.programs } : {}),
      ...(lists.subPrograms.length ? { subPrograms: lists.subPrograms } : {}),
      ...(photoLevels.length ? { salesPhotoViewLevels: photoLevels } : {}),
      ...(allowApproveOverride ? { allowApproveOverride: true } : {}),
      ...(overrideGraceDays > 0 ? { overrideGraceDays } : {}),
      ...(campaigns ? { campaigns: true } : {}),
      ...(campaignPeriods.length ? { campaignPeriods: campaignPeriods as unknown as Prisma.InputJsonValue } : {}),
      ...(campaignHistory ? { campaignHistory: true } : {}),
    };

    const setting = await this.prisma.programSetting.upsert({
      where: { clientId_settingKey: { clientId, settingKey: 'visibilityConfig' } },
      update: { settingValue: value, updatedById: user.sub },
      create: {
        clientId,
        settingKey: 'visibilityConfig',
        settingValue: value,
        category: 'visibility',
        description: 'Visibility (POSM) capture configuration',
        updatedById: user.sub,
      },
    });

    await this.prisma.auditLog.create({
      data: {
        action: 'UPDATE',
        entityType: 'PROGRAM_SETTINGS',
        entityId: setting.id,
        actorId: user.sub,
        // S3: when this write seeded the first campaign period, the audit row names where its month came from.
        metadata: { key: 'visibilityConfig', value, ...(seededFrom ? { campaignPeriodsSeededFrom: seededFrom } : {}) },
      },
    });
    // Audit #4: a DEDICATED row for the owner-only approve-override switch whenever it changes (before → after, who).
    if (overrideChanged) {
      await this.prisma.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'PROGRAM_SETTINGS',
          entityId: setting.id,
          actorId: user.sub,
          metadata: {
            key: 'visibilityConfig.allowApproveOverride',
            before: overrideBefore,
            after: allowApproveOverride,
            actorRole: user.role,
            actorName: user.name ?? null,
          },
        },
      });
    }
    // Visibility campaigns: a DEDICATED row for the owner-only switch whenever it changes (before → after, who).
    if (campaignsChanged) {
      await this.prisma.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'PROGRAM_SETTINGS',
          entityId: setting.id,
          actorId: user.sub,
          metadata: {
            key: CAMPAIGNS_AUDIT_KEY,
            before: campaignsBefore,
            after: campaigns,
            campaignPeriodsBefore: periodsBefore as unknown as Prisma.InputJsonValue,
            campaignPeriodsAfter: campaignPeriods as unknown as Prisma.InputJsonValue,
            ...(seededFrom ? { campaignPeriodsSeededFrom: seededFrom } : {}),
            ...(keepCurrentMonth ? { keptSwitchOffMonth: curMonth } : {}),
            actorRole: user.role,
            actorName: user.name ?? null,
          },
        },
      });
    }

    // A DEDICATED audit row for the owner-only override grace whenever it changes (before → after, who).
    if (graceChanged) {
      await this.prisma.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'PROGRAM_SETTINGS',
          entityId: setting.id,
          actorId: user.sub,
          metadata: {
            key: 'visibilityConfig.overrideGraceDays',
            before: graceBefore,
            after: overrideGraceDays,
            actorRole: user.role,
            actorName: user.name ?? null,
          },
        },
      });
    }

    // Bust the per-instance settings cache so the overlay re-reads this write.
    this.tenantSettings.invalidate(clientId);

    const settings = await this.tenantSettings.getEffectiveSettings(clientId);
    return { visibilityConfig: settings.visibilityConfig };
  }

  /**
   * S3: the FIRST month the campaigns switch was turned on for this tenant — the earliest dedicated switch audit row
   * (entityType PROGRAM_SETTINGS on this tenant's visibilityConfig row, metadata.key 'visibilityConfig.campaigns',
   * metadata.after true; its IST month); else the legacy `campaignsFromMonth`; else the current IST month.
   */
  private async firstSwitchOnMonth(
    clientId: string,
    legacyFromMonth: string | undefined,
    curMonth: string,
  ): Promise<{ month: string; source: 'AUDIT_LOG' | 'CAMPAIGNS_FROM_MONTH' | 'CURRENT_MONTH' }> {
    const setting = await this.prisma.programSetting.findUnique({
      where: { clientId_settingKey: { clientId, settingKey: 'visibilityConfig' } },
      select: { id: true },
    });
    if (setting) {
      const row = await this.prisma.auditLog.findFirst({
        where: {
          entityType: 'PROGRAM_SETTINGS',
          entityId: setting.id,
          AND: [
            { metadata: { path: ['key'], equals: CAMPAIGNS_AUDIT_KEY } },
            { metadata: { path: ['after'], equals: true } },
          ],
        },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      });
      if (row?.createdAt) {
        const m = istMonthKey(row.createdAt);
        // Never later than now (clock skew guard) — a month after the current one would hide this month's campaigns.
        return { month: m <= curMonth ? m : curMonth, source: 'AUDIT_LOG' };
      }
    }
    if (isCampaignMonth(legacyFromMonth)) return { month: legacyFromMonth, source: 'CAMPAIGNS_FROM_MONTH' };
    return { month: curMonth, source: 'CURRENT_MONTH' };
  }

  // ── Capture form (versioned) ─────────────────────────────────────────────────

  /** The tenant's current capture form, or null if none has been authored yet. */
  async getForm(clientId: string) {
    await this.assertEnabled(clientId);
    return this.prisma.visibilityForm.findUnique({ where: { clientId } });
  }

  /** A specific historical form version (for rendering an old capture coherently, D11). */
  async getFormVersion(clientId: string, version: number) {
    await this.assertEnabled(clientId);
    const snap = await this.prisma.visibilityFormVersion.findUnique({
      where: { clientId_version: { clientId, version } },
    });
    if (!snap) throw new NotFoundException('Visibility form version not found.');
    return snap;
  }

  /**
   * Upsert the current form AND append an immutable version snapshot in ONE transaction
   * (mirrors SchemeAdminService.upsertEnrollmentForm). The version bumps on every call;
   * the append is guaranteed unique by the monotonically-increasing version
   * (@@unique[clientId, version]). Validated via the pure helper before persisting.
   */
  async upsertForm(user: JwtPayload, formSchema: Record<string, unknown>) {
    const clientId = user.clientId;
    await this.assertEnabled(clientId);
    await this.assertPhotoMode(clientId);

    const errors = validateFormSchema(formSchema);
    if (errors.length > 0) {
      throw new BadRequestException(`Form validation failed: ${errors.join(' | ')}`);
    }
    const schemaJson = formSchema as Prisma.InputJsonValue;

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.visibilityForm.findUnique({ where: { clientId } });
      const nextVersion = (existing?.version ?? 0) + 1;

      const form = await tx.visibilityForm.upsert({
        where: { clientId },
        update: { formSchema: schemaJson, version: nextVersion, updatedAt: new Date() },
        create: { clientId, formSchema: schemaJson, version: nextVersion },
      });

      const formVersion = await tx.visibilityFormVersion.create({
        data: { clientId, version: nextVersion, formSchema: schemaJson },
      });

      return { form, formVersion };
    });
  }

  // ── Outlets in scope (admin view) ────────────────────────────────────────────

  /**
   * The outlets in visibility scope — THE single in-scope rule (visibilityUniverseWhere: not soft-deleted /
   * deactivated, KYC-approved `isActive`, kycIntent not NOT_INTERESTED / PARKED, outletType.code ∈
   * config.outletScope, and the optional programs / subPrograms narrowing). An empty scope yields no outlets
   * (an `in: []` match). Optional name/code/zone/state filters narrow further.
   */
  async listOutletsInScope(clientId: string, filters: ScopeOutletsQueryDto = {}) {
    await this.assertEnabled(clientId);
    const config = await this.getConfig(clientId);

    // THE single in-scope rule (visibilityUniverseBase — the same outlets the report counts and reps can capture).
    // It owns the top-level OR (kycIntent), so the text search goes under AND.
    const where: Prisma.OutletWhereInput = { ...visibilityUniverseBase(clientId, config.outletScope) };
    if (filters.zone) where.zone = filters.zone;
    if (filters.state) where.state = filters.state;
    if (filters.q) {
      where.AND = [
        {
          OR: [
            { name: { contains: filters.q, mode: 'insensitive' } },
            { outletCode: { contains: filters.q, mode: 'insensitive' } },
          ],
        },
      ];
    }

    const outlets = await this.prisma.outlet.findMany({
      // APPLIES-TO (D12): programs/subPrograms narrow the type scope (no-op → `where` unchanged).
      where: withVisibilityProgramWhere(where, config),
      select: {
        id: true,
        outletCode: true,
        name: true,
        outletTypeId: true,
        zone: true,
        state: true,
        latitude: true,
        longitude: true,
        outletType: { select: { code: true, name: true } },
      },
      orderBy: { name: 'asc' },
    });

    return { outlets, outletScope: config.outletScope, total: outlets.length };
  }
}
