import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ScratchFeatureGuard, SCRATCH_MODULE_OFF_MESSAGE } from './scratch-feature.guard';

function ctx(user: unknown) {
  const req: Record<string, unknown> = { user };
  return {
    req,
    context: { switchToHttp: () => ({ getRequest: () => req }) } as never,
  };
}

function guardWith(row: unknown, throws = false) {
  const findUnique = jest.fn(async () => {
    if (throws) throw new Error('db down');
    return row;
  });
  const prisma = { client: { findUnique } } as never;
  return { guard: new ScratchFeatureGuard(prisma), findUnique };
}

const admin = { sub: 'u1', role: 'CLIENT_ADMIN', clientId: 'pladisindia' };

describe('ScratchFeatureGuard', () => {
  it('admits a tenant whose features.scratchCards is exactly true (uncached read, filtered by the JWT clientId)', async () => {
    const { guard, findUnique } = guardWith({ features: { scratchCards: true }, status: 'ACTIVE' });
    const { context, req } = ctx(admin);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'pladisindia' }, select: { features: true, status: true } });
    expect(req.scratchFeatures).toEqual({ scratchCards: true, scratchOnly: false });
  });

  it.each([
    ['flag absent (Deoleo/Bajaj)', { features: {}, status: 'ACTIVE' }],
    ['flag false', { features: { scratchCards: false }, status: 'ACTIVE' }],
    ['flag a truthy non-boolean', { features: { scratchCards: 'true' }, status: 'ACTIVE' }],
    ['client INACTIVE', { features: { scratchCards: true }, status: 'INACTIVE' }],
    ['no client row', null],
  ])('404s with a clear message when %s', async (_l, row) => {
    const { guard } = guardWith(row);
    await expect(guard.canActivate(ctx(admin).context)).rejects.toThrow(new NotFoundException(SCRATCH_MODULE_OFF_MESSAGE));
  });

  it('fails CLOSED on a read error (404, never admits)', async () => {
    const { guard } = guardWith(null, true);
    await expect(guard.canActivate(ctx(admin).context)).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each(['GIFSY_ADMIN', 'GIFSY_STAFF'])('un-assumed %s ⇒ 400 "assume a brand first" (no tenant context)', async (role) => {
    const { guard, findUnique } = guardWith({ features: { scratchCards: true }, status: 'ACTIVE' });
    await expect(guard.canActivate(ctx({ sub: 'g', role, clientId: 'gifsy' }).context)).rejects.toThrow(BadRequestException);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('assumed GIFSY_ADMIN is checked against the ASSUMED tenant', async () => {
    const { guard, findUnique } = guardWith({ features: { scratchCards: true }, status: 'ACTIVE' });
    await expect(
      guard.canActivate(ctx({ sub: 'g', role: 'GIFSY_ADMIN', clientId: 'pladisindia', assumed: true }).context),
    ).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'pladisindia' } }));
  });

  it('no user / no clientId ⇒ 404 (never admits)', async () => {
    const { guard } = guardWith({ features: { scratchCards: true }, status: 'ACTIVE' });
    await expect(guard.canActivate(ctx(undefined).context)).rejects.toBeInstanceOf(NotFoundException);
    await expect(guard.canActivate(ctx({ sub: 'x', role: 'CLIENT_ADMIN' }).context)).rejects.toBeInstanceOf(NotFoundException);
  });
});
