// GET /v1/settings — operator-internal keys are stripped for non-admin roles (partner / sales / MIS): creditsPayouts,
// the upload-deductions switch and the Same-store growth new-outlet cut-off. Admins (Gifsy / client) get them.
// Run: npx jest src/tenant/tenant-settings.controller.spec.ts
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { TenantSettingsController } from './tenant-settings.controller';
import { TenantSettingsService } from './tenant-settings.service';
import type { TenantService } from './tenant.service';

function controller(cutoff: string | null) {
  const svc = new TenantSettingsService({
    programSetting: {
      findMany: jest.fn().mockResolvedValue(cutoff ? [{ settingKey: 'newOutletCutoffDate', settingValue: cutoff }] : []),
    },
  } as never);
  const tenant = { resolveVisibilityCaptureMode: jest.fn().mockResolvedValue('PHOTO_APPROVAL') } as unknown as TenantService;
  return new TenantSettingsController(svc, tenant);
}
const as = (role: string) => ({ sub: 'u', role, clientId: 'bajaj' }) as JwtPayload;

describe('TenantSettingsController.get — newOutletCutoffDate visibility', () => {
  it.each(['GIFSY_ADMIN', 'CLIENT_ADMIN'])('%s receives the cut-off', async (role) => {
    const res = await controller('2026-05-01').get(as(role));
    expect(res).toHaveProperty('newOutletCutoffDate', '2026-05-01');
    expect(res).toHaveProperty('creditsPayouts');
  });

  it.each(['SALES', 'PARTNER', 'MIS_USER', 'OUTLET_OWNER'])('%s never receives it (nor the other operator-internal keys)', async (role) => {
    const res = await controller('2026-05-01').get(as(role));
    expect(res).not.toHaveProperty('newOutletCutoffDate');
    expect(res).not.toHaveProperty('creditsPayouts');
    expect(res).not.toHaveProperty('creditUploadNegativeDeductions');
    expect(res).toHaveProperty('conversionRate');
  });
});
