import { BadRequestException, NotFoundException } from '@nestjs/common';
import { spinFlagsOf } from '../../scratch/campaign-live';
import { SPIN_MODULE_OFF_MESSAGE, SpinFeatureGuard } from './spin-feature.guard';

function ctx(user: unknown) {
  const req: Record<string, unknown> = { user };
  return { req, context: { switchToHttp: () => ({ getRequest: () => req }) } as never };
}

function guardWith(row: unknown, throws = false) {
  const findUnique = jest.fn(async () => {
    if (throws) throw new Error('db down');
    return row;
  });
  return { guard: new SpinFeatureGuard({ client: { findUnique } } as never), findUnique };
}

const admin = { sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'acme' };

describe('SpinFeatureGuard', () => {
  it('admits a tenant whose features.spinWheel is exactly true (uncached read, filtered by the JWT clientId)', async () => {
    const { guard, findUnique } = guardWith({ features: { spinWheel: true }, status: 'ACTIVE' });
    const { context, req } = ctx(admin);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'acme' }, select: { features: true, status: true } });
    expect(req.spinFeatures).toEqual({ spinWheel: true, spinOnly: false });
  });

  it.each([
    ['flag absent (Deoleo/Bajaj)', { features: {}, status: 'ACTIVE' }],
    ['scratch client without the wheel (Pladis)', { features: { scratchCards: true, scratchOnly: true }, status: 'ACTIVE' }],
    ['flag false', { features: { spinWheel: false }, status: 'ACTIVE' }],
    ['flag a truthy non-boolean', { features: { spinWheel: 'true' }, status: 'ACTIVE' }],
    ['spinOnly without spinWheel', { features: { spinOnly: true }, status: 'ACTIVE' }],
    ['client INACTIVE', { features: { spinWheel: true }, status: 'INACTIVE' }],
    ['no client row', null],
  ])('404s with a clear message when %s', async (_l, row) => {
    await expect(guardWith(row).guard.canActivate(ctx(admin).context)).rejects.toThrow(new NotFoundException(SPIN_MODULE_OFF_MESSAGE));
  });

  it('fails CLOSED on a read error, no user, or no clientId', async () => {
    await expect(guardWith(null, true).guard.canActivate(ctx(admin).context)).rejects.toBeInstanceOf(NotFoundException);
    const { guard } = guardWith({ features: { spinWheel: true }, status: 'ACTIVE' });
    await expect(guard.canActivate(ctx(undefined).context)).rejects.toBeInstanceOf(NotFoundException);
    await expect(guard.canActivate(ctx({ sub: 'x', role: 'CLIENT_ADMIN' }).context)).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each(['GIFSY_ADMIN', 'GIFSY_STAFF'])('un-assumed %s ⇒ 400 "assume a brand first", no read', async (role) => {
    const { guard, findUnique } = guardWith({ features: { spinWheel: true }, status: 'ACTIVE' });
    await expect(guard.canActivate(ctx({ sub: 'g', role, clientId: 'gifsy' }).context)).rejects.toThrow(BadRequestException);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('assumed GIFSY_ADMIN is checked against the ASSUMED tenant', async () => {
    const { guard, findUnique } = guardWith({ features: { spinWheel: true }, status: 'ACTIVE' });
    await expect(guard.canActivate(ctx({ sub: 'g', role: 'GIFSY_ADMIN', clientId: 'acme', assumed: true }).context)).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'acme' } }));
  });
});

describe('spinFlagsOf', () => {
  it('only a real boolean true counts; junk blobs are all-false', () => {
    expect(spinFlagsOf({ spinWheel: true, spinOnly: true })).toEqual({ spinWheel: true, spinOnly: true });
    for (const junk of [null, undefined, 'x', [true], {}, { spinWheel: 1, spinOnly: 'true' }]) {
      expect(spinFlagsOf(junk)).toEqual({ spinWheel: false, spinOnly: false });
    }
  });
});
