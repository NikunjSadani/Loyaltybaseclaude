import { Controller, Get } from '@nestjs/common';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { TenantSettingsService, EffectiveSettings, OutletTypeOption } from './tenant-settings.service';
import { TenantService, VisibilityCaptureMode } from './tenant.service';
import { ScratchOnlyAllowed } from '../scratch/scratch-only/scratch-only-allowed.decorator';

type SettingsResponse = (EffectiveSettings | Omit<EffectiveSettings, 'creditsPayouts' | 'creditUploadNegativeDeductions' | 'newOutletCutoffDate'>) & {
  visibilityCaptureMode: VisibilityCaptureMode;
};

/**
 * GET /v1/settings — the caller-tenant's effective settings, for the partner/sales/admin
 * front-ends (replaces the browser localStorage blob as the source of truth). Any
 * authenticated user may read their OWN tenant's settings (scoped by JWT clientId — no
 * cross-tenant exposure). The whole `creditsPayouts` block (safety caps, cutoff day,
 * notify emails) is operator-internal, so it is omitted entirely for non-admin roles —
 * partner/sales never consume it.
 */
@Controller('settings')
export class TenantSettingsController {
  constructor(
    private readonly settings: TenantSettingsService,
    private readonly tenant: TenantService,
  ) {}

  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: admin layout useGifsySettings (lib/gifsy-settings.ts)
  @ScratchOnlyAllowed()
  @Get()
  async get(@CurrentUser() user: JwtPayload): Promise<SettingsResponse> {
    const [eff, visibilityCaptureMode] = await Promise.all([
      this.settings.getEffectiveSettings(user.clientId),
      // Authoritative ClientConfig flag — included so the sales shell (which cannot read the
      // admin-only /admin/settings/config) can gate the visibility-photo action correctly.
      this.tenant.resolveVisibilityCaptureMode(user.clientId),
    ]);
    const isAdmin = user.role === 'GIFSY_ADMIN' || user.role === 'CLIENT_ADMIN';
    if (isAdmin) return { ...eff, visibilityCaptureMode };
    // creditUploadNegativeDeductions (upload deductions switch) is operator-internal too, and so is the Same-store
    // growth new-outlet cut-off (admin-only report config; the Overview gets it inside its own dashboard response).
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { creditsPayouts, creditUploadNegativeDeductions, newOutletCutoffDate, ...rest } = eff;
    return { ...rest, visibilityCaptureMode };
  }

  /**
   * GET /v1/settings/outlet-types — the caller-tenant's ENABLED outlet types as
   * `{ code, label, name, displayName }[]`, scoped by the JWT clientId. Deliberately on the
   * role-open `settings` controller (no `@Roles`) so EVERY authenticated tenant user —
   * SALES, KYC reviewers, CLIENT_ADMIN/GIFSY_ADMIN and PARTNER — can read the per-tenant
   * outlet-type DISPLAY labels their picker/filter/label surfaces need. `displayName` is the
   * per-tenant override (null when unset, e.g. Deoleo) so each FE surface keeps its own
   * current hardcoded label as the fallback and stays byte-identical.
   */
  @Get('outlet-types')
  async outletTypes(@CurrentUser() user: JwtPayload): Promise<OutletTypeOption[]> {
    return this.settings.getOutletTypes(user.clientId);
  }
}
