import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ScratchPublicController } from './scratch-public.controller';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('ScratchPublicController — wiring (§5.3)', () => {
  it('passes the body revealKey to the service (lost-reply retry, 2026-12-04); no body ⇒ undefined', async () => {
    const svc = { view: jest.fn(async () => ({})), opened: jest.fn(), captureUpi: jest.fn(), reveal: jest.fn() };
    const c = new ScratchPublicController(svc as any);
    await c.reveal('tok', { revealKey: 'k-1234567890' }, 'pladisindia');
    expect(svc.reveal).toHaveBeenLastCalledWith('tok', 'pladisindia', null, 'k-1234567890');
    await c.reveal('tok', undefined, 'pladisindia');
    expect(svc.reveal).toHaveBeenLastCalledWith('tok', 'pladisindia', null, undefined);
  });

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
    expect(svc.view).toHaveBeenCalledWith('tok', 'pladisindia', null); // no edge-stamped IP ⇒ null, never req.ip
    const dto = { method: 'QR' as const, acceptTerms: true, acceptConsent: true, upiId: 'a@ybl' };
    await c.upi('tok', dto, 'pladisindia');
    expect(svc.captureUpi).toHaveBeenCalledWith('tok', 'pladisindia', dto, null);
  });

  it('passes the edge-stamped client IP only with the matching edge secret', async () => {
    const saved = process.env.EDGE_SECRET;
    process.env.EDGE_SECRET = 'edge-s3cret';
    try {
      const svc = { view: jest.fn(async () => ({})), opened: jest.fn(), captureUpi: jest.fn(), reveal: jest.fn() };
      const c = new ScratchPublicController(svc as any);
      await c.reveal('tok', {}, 'pladisindia', { 'x-edge-secret': 'edge-s3cret', 'x-edge-client-ip': '203.0.113.9' });
      expect(svc.reveal).toHaveBeenCalledWith('tok', 'pladisindia', '203.0.113.9', undefined);
      await c.opened('tok', 'pladisindia', { 'x-edge-secret': 'forged', 'x-edge-client-ip': '203.0.113.9' });
      expect(svc.opened).toHaveBeenCalledWith('tok', 'pladisindia', null);
    } finally {
      if (saved === undefined) delete process.env.EDGE_SECRET;
      else process.env.EDGE_SECRET = saved;
    }
  });
});
