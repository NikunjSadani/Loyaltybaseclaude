/**
 * VisibilityGuideController — route guards: GIFSY_ADMIN + CLIENT_ADMIN only (MIS / sales → RolesGuard 403),
 * reads `visibility:read`, writes `visibility:write`; handlers pass the caller through to the service.
 *
 * Run: npx jest src/visibility/visibility-guide.controller.spec.ts
 */
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import { VisibilityGuideController } from './visibility-guide.controller';
import { JwtPayload } from '../common/decorators/current-user.decorator';

const proto = VisibilityGuideController.prototype as unknown as Record<string, unknown>;
const perm = (m: string) => Reflect.getMetadata(PERMISSION_KEY, proto[m] as object);

describe('VisibilityGuideController', () => {
  it('class is limited to GIFSY_ADMIN + CLIENT_ADMIN and no handler overrides it', () => {
    expect(Reflect.getMetadata(ROLES_KEY, VisibilityGuideController)).toEqual(['GIFSY_ADMIN', 'CLIENT_ADMIN']);
    for (const m of Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor')) {
      expect(Reflect.getMetadata(ROLES_KEY, proto[m] as object)).toBeUndefined();
    }
  });

  it.each(['overview', 'outletValues', 'preview', 'history', 'getVersion'])('%s requires visibility:read', (m) => {
    expect(perm(m)).toBe('visibility:read');
  });

  it.each([
    'setSettings', 'uploadMedia', 'createVersion', 'updateVersion', 'deleteVersion',
    'createCampaign', 'updateCampaign', 'deleteCampaign',
  ])('%s requires visibility:write', (m) => {
    expect(perm(m)).toBe('visibility:write');
  });

  it('passes the caller + params through', async () => {
    const svc = {
      updateVersion: jest.fn().mockResolvedValue('ok'),
      history: jest.fn().mockResolvedValue('h'),
      getOutletValues: jest.fn().mockResolvedValue('v'),
    };
    const ctrl = new VisibilityGuideController(svc as never);
    const user = { sub: 'u', role: 'CLIENT_ADMIN', clientId: 't1' } as JwtPayload;
    const dto = { grid: {}, expectedUpdatedAt: 'x' };
    await ctrl.updateVersion(user, 'v1', dto);
    expect(svc.updateVersion).toHaveBeenCalledWith(user, 'v1', dto);
    await ctrl.history(user, {});
    expect(svc.history).toHaveBeenCalledWith(user, 1);
    await ctrl.outletValues(user, { versionId: 'v1' });
    expect(svc.getOutletValues).toHaveBeenCalledWith(user, 'v1');
  });
});
