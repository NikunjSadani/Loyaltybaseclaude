/**
 * PointsEngineSettingsController — the dedicated, owner-only writer for the per-tenant Points Engine
 * flags (Wave 2). directCreditEnabled enables an in-portal wallet-crediting shortcut, so — exactly like
 * the TDS-config and notification-templates money/control settings — it is written ONLY here, never via
 * the generic PUT /v1/admin/settings (which is fenced off for the `pointsEngine` key at the data
 * boundary in AdminCoreService.upsertSetting). The write goes through the EXISTING settings write path
 * (upsertSetting with allowPlatformOnlyKey) so the config-change AuditLog fires and the settings cache
 * is busted — never a re-implementation of the settings store.
 *
 *   PUT /v1/admin/points-engine/settings  { clientId, enabled, directCreditEnabled }  (GIFSY_ADMIN-only)
 *   GET /v1/admin/points-engine/settings?clientId=                                     (GIFSY any / tenant own)
 */

import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Put, Query } from '@nestjs/common';
import { AdminCoreService } from '../admin-core/admin-core.service';
import { CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY, TenantSettingsService, creditDeductionsLockKey } from '../tenant/tenant-settings.service';
import { PrismaService } from '../prisma/prisma.service';
import { UpsertSettingDto } from '../admin-core/dto/settings.dto';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide } from '../common/tenant-scope';
import { Roles } from '../common/decorators/roles.decorator';
import {
  GetPointsEngineSettingsQueryDto,
  SetPointsEngineSettingsDto,
} from './dto/points-engine-settings.dto';

/** Refusal when negative rate points are turned ON while the client's credit-upload deductions are OFF (audit I3). */
export const ALLOW_NEGATIVE_NEEDS_UPLOAD_DEDUCTIONS =
  "Turn on this client's credit-upload deductions first — negative points can only ever be applied by uploading the credit file.";

/** 409 when the credit-upload deduction switch is being changed (or a deducting confirm runs) at the same moment. */
export const POINTS_ENGINE_SETTINGS_BUSY =
  "The client's credit-upload deduction switch is being changed or a credits confirm is running — try again in a minute. Nothing was changed.";

@Controller('admin/points-engine/settings')
export class PointsEngineSettingsController {
  constructor(
    private readonly adminCore: AdminCoreService,
    private readonly tenantSettings: TenantSettingsService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * GET the effective per-tenant Points Engine flags. CLIENT_ADMIN is pinned to their own (assumed)
   * tenant; an un-assumed GIFSY_ADMIN may read any tenant via ?clientId= (defaulting to their own).
   */
  @Get()
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  async get(@CurrentUser() user: JwtPayload, @Query() q: GetPointsEngineSettingsQueryDto) {
    const clientId = platformWide(user) && q.clientId ? q.clientId : user.clientId;
    const s = await this.tenantSettings.getEffectiveSettings(clientId);
    return {
      clientId,
      enabled: s.pointsEngine.enabled,
      directCreditEnabled: s.pointsEngine.directCreditEnabled,
      firstLiveMonth: s.pointsEngine.firstLiveMonth ?? null,
      allowNegativeRatePoints: s.pointsEngine.allowNegativeRatePoints === true,
      // The client's credit-upload deduction switch — negative points can only ever be applied through it (audit I3).
      creditUploadNegativeDeductions: s.creditUploadNegativeDeductions === true,
    };
  }

  /**
   * SET the per-tenant Points Engine flags (GIFSY_ADMIN-only). Writes under the TARGET tenant's scope
   * via upsertSetting with allowPlatformOnlyKey; operator identity (user.sub) is preserved for the audit.
   */
  @Put()
  @Roles('GIFSY_ADMIN')
  async set(@CurrentUser() user: JwtPayload, @Body() dto: SetPointsEngineSettingsDto) {
    // This is a PER-TENANT money control (directCreditEnabled turns on in-portal wallet crediting). The flag
    // is written for the TARGET tenant (dto.clientId), so an operator may set it in one of two ways:
    //   • from an UN-ASSUMED Gifsy session (platform-wide) — may target ANY tenant via dto.clientId; or
    //   • while ASSUMED INTO the target tenant itself (dto.clientId === the assumed tenant) — the natural
    //     "work in the brand, then enable it" flow.
    // What stays forbidden is editing ONE tenant's money flag from INSIDE a DIFFERENT tenant's context: an
    // assumed operator can only touch the brand they are working in (they cannot pass another tenant's id).
    // This keeps the cross-tenant safety the old un-assumed-only rule aimed at, without the dead-end where a
    // per-tenant flag could not be reached from the only place a tenant is selected (the assumed brand).
    if (!platformWide(user) && dto.clientId !== user.clientId) {
      throw new ForbiddenException(
        'You can only change Points Engine settings for the brand you are currently working in. Switch into that brand, or exit to an un-assumed Gifsy session.',
      );
    }
    // firstLiveMonth omitted → keep the stored value (the flag toggles must never wipe the imported-months guard).
    const firstLiveMonth =
      dto.firstLiveMonth === undefined
        ? await this.tenantSettings.getPointsEngineFirstLiveMonthUncached(dto.clientId)
        : dto.firstLiveMonth;
    // allowNegativeRatePoints omitted → keep the stored value (same rule as firstLiveMonth). Stored only when true, so
    // every tenant that never turns it on keeps a byte-identical `pointsEngine` row.
    const allowNegativeRatePoints =
      dto.allowNegativeRatePoints === undefined
        ? await this.tenantSettings.getPointsEngineAllowNegativeRatePointsUncached(dto.clientId)
        : dto.allowNegativeRatePoints === true;
    const settingDto: UpsertSettingDto = {
      key: 'pointsEngine',
      value: {
        enabled: dto.enabled,
        directCreditEnabled: dto.directCreditEnabled,
        ...(firstLiveMonth ? { firstLiveMonth } : {}),
        ...(allowNegativeRatePoints ? { allowNegativeRatePoints: true } : {}),
      },
      category: 'pointsEngine',
      description:
        'Points Compute Engine per-tenant flags (preview enabled + Gifsy-gated in-portal direct crediting).',
    };
    const write = () => this.adminCore.upsertSetting({ ...user, clientId: dto.clientId }, settingDto, { allowPlatformOnlyKey: true });
    if (dto.allowNegativeRatePoints === true) {
      // Turning negative rate points ON needs the client's credit-upload deduction switch ON — the upload is the only place
      // a deduction can ever be applied. Round-7 race fix: the switch is read AND this setting written while holding the
      // switch's own advisory lock (the console toggle takes it exclusively), so the switch can't be turned OFF in between.
      // Try, never wait: busy → 409, nothing changed.
      await this.prisma.$transaction(async (tx) => {
        const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${creditDeductionsLockKey(dto.clientId)}, 0)) AS locked`;
        if (lock?.locked !== true) throw new ConflictException(POINTS_ENGINE_SETTINGS_BUSY);
        const sw = await tx.programSetting.findUnique({
          where: { clientId_settingKey: { clientId: dto.clientId, settingKey: CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY } },
          select: { settingValue: true },
        });
        if (sw?.settingValue !== true) throw new BadRequestException(ALLOW_NEGATIVE_NEEDS_UPLOAD_DEDUCTIONS);
        await write();
      });
    } else {
      await write();
    }
    // Same shape as GET: the page replaces its state with this response, so leaving the client's credit-upload deduction
    // switch out made it read as OFF and showed a false red warning after every Save. Read it fresh (never the cache).
    const uploadSwitch = await this.prisma.programSetting.findUnique({
      where: { clientId_settingKey: { clientId: dto.clientId, settingKey: CREDIT_UPLOAD_NEGATIVE_DEDUCTIONS_KEY } },
      select: { settingValue: true },
    });
    return {
      clientId: dto.clientId,
      enabled: dto.enabled,
      directCreditEnabled: dto.directCreditEnabled,
      firstLiveMonth: firstLiveMonth ?? null,
      allowNegativeRatePoints,
      creditUploadNegativeDeductions: uploadSwitch?.settingValue === true,
    };
  }
}
