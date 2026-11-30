import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ScratchPublicController } from './scratch-public.controller';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('ScratchPublicController — wiring (§5.3)', () => {
  it('is @Public (no session) and skips the shared IP throttler', () => {
    expect(Reflect.getMetadata('isPublic', ScratchPublicController)).toBe(true);
    const keys = Reflect.getMetadataKeys(ScratchPublicController).map(String);
    expect(keys.some((k) => k.startsWith('THROTTLER:SKIP'))).toBe(true);
    expect(Reflect.getMetadata(PATH_METADATA, ScratchPublicController)).toBe('public/scratch');
  });

  it('only the read-only view is a GET (M6); every state change is a POST', () => {
    const proto = ScratchPublicController.prototype as any;
    expect(Reflect.getMetadata(METHOD_METADATA, proto.view)).toBe(RequestMethod.GET);
    for (const m of ['opened', 'upi', 'reveal']) expect(Reflect.getMetadata(METHOD_METADATA, proto[m])).toBe(RequestMethod.POST);
  });

  it('passes the proxy-set tenant header to the service', async () => {
    const svc = { view: jest.fn(async () => ({})), opened: jest.fn(), captureUpi: jest.fn(), reveal: jest.fn() };
    const c = new ScratchPublicController(svc as any);
    await c.view('tok', 'pladisindia');
    expect(svc.view).toHaveBeenCalledWith('tok', 'pladisindia');
    const dto = { method: 'QR' as const, acceptTerms: true, acceptConsent: true, upiId: 'a@ybl' };
    await c.upi('tok', dto, 'pladisindia');
    expect(svc.captureUpi).toHaveBeenCalledWith('tok', 'pladisindia', dto);
  });
});
