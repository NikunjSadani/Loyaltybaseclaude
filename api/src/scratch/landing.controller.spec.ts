import 'reflect-metadata';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { ScratchLandingController } from './landing.controller';
import { ScratchFeatureGuard } from './scratch-feature.guard';

function ctl(features: unknown, throws?: Error) {
  const resolveClient = jest.fn(async () => {
    if (throws) throw throws;
    return { features };
  });
  return { c: new ScratchLandingController({ resolveClient } as never), resolveClient };
}

describe('GET /v1/scratch/landing (§5.0, M1)', () => {
  it('is GET scratch/landing', () => {
    expect(Reflect.getMetadata(PATH_METADATA, ScratchLandingController)).toBe('scratch');
    const h = ScratchLandingController.prototype.landing;
    expect(Reflect.getMetadata(PATH_METADATA, h)).toBe('landing');
    expect(Reflect.getMetadata(METHOD_METADATA, h)).toBe(RequestMethod.GET);
  });

  it('answers EVERY staff role incl. MIS_USER and GIFSY_STAFF', () => {
    const roles: string[] = Reflect.getMetadata(ROLES_KEY, ScratchLandingController.prototype.landing);
    for (const r of ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR', 'CLIENT_ADMIN', 'MIS_USER', 'GIFSY_ADMIN', 'GIFSY_STAFF']) {
      expect(roles).toContain(r);
    }
  });

  it('is NOT behind ScratchFeatureGuard (must answer flag-less tenants)', () => {
    const onClass = Reflect.getMetadata(GUARDS_METADATA, ScratchLandingController) ?? [];
    const onMethod = Reflect.getMetadata(GUARDS_METADATA, ScratchLandingController.prototype.landing) ?? [];
    expect([...onClass, ...onMethod]).not.toContain(ScratchFeatureGuard);
  });

  it('returns exactly {scratchCards, scratchOnly, spinWheel, spinOnly} for the JWT tenant', async () => {
    const { c, resolveClient } = ctl({ scratchCards: true, scratchOnly: true, rbacEnforcement: true });
    await expect(c.landing({ sub: 'u', role: 'MIS_USER', clientId: 'pladisindia', phone: '', name: '' })).resolves.toEqual({
      scratchCards: true,
      scratchOnly: true,
      spinWheel: false,
      spinOnly: false,
    });
    expect(resolveClient).toHaveBeenCalledWith('pladisindia');
  });

  it('flag-less tenant (Deoleo/Bajaj) ⇒ false/false; non-boolean values are false', async () => {
    await expect(ctl({}).c.landing({ sub: 'u', role: 'CLIENT_ADMIN', clientId: 'deoleo', phone: '', name: '' })).resolves.toEqual({
      scratchCards: false,
      scratchOnly: false,
      spinWheel: false,
      spinOnly: false,
    });
    await expect(
      ctl({ scratchCards: 'yes', scratchOnly: 1, spinWheel: 'true', spinOnly: 1 }).c.landing({ sub: 'u', role: 'SALES_SO', clientId: 'bajaj', phone: '', name: '' }),
    ).resolves.toEqual({ scratchCards: false, scratchOnly: false, spinWheel: false, spinOnly: false });
  });

  it.each([
    ['loyalty + wheel', { spinWheel: true }],
    ['scratch-only + wheel', { scratchCards: true, scratchOnly: true, spinWheel: true }],
    ['wheel-only', { spinWheel: true, spinOnly: true }],
  ])('wheel switches are returned as stored: %s', async (_l, features) => {
    const off = { scratchCards: false, scratchOnly: false, spinWheel: false, spinOnly: false };
    await expect(ctl(features).c.landing({ sub: 'u', role: 'ZONAL_ADMIN', clientId: 'acme', phone: '', name: '' })).resolves.toEqual({ ...off, ...features });
  });

  it('a resolve error PROPAGATES (the FE fails closed on error — never a silent false/false)', async () => {
    const { c } = ctl(null, new Error('db down'));
    await expect(c.landing({ sub: 'u', role: 'SALES_SO', clientId: 'pladisindia', phone: '', name: '' })).rejects.toThrow('db down');
  });
});
