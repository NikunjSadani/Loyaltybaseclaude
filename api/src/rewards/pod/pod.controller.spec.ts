import { Readable } from 'node:stream';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../../common/decorators/require-permission.decorator';
import { PodController, PodPublicController, VendorPodController } from './pod.controller';
import { PodService } from './pod.service';

jest.setTimeout(30_000);

/** Route-level guarantees: the coarse role / permission floor, multer limits, and the public route's headers. */
describe('POD controllers', () => {
  let app: INestApplication;
  const bytes = Buffer.from('%PDF-1.7 test');
  const svc = {
    listForPortal: jest.fn(async () => ({ files: [] })),
    uploadForPortal: jest.fn(async (_u: unknown, _id: string, files: Express.Multer.File[]) => ({ received: files.length })),
    remove: jest.fn(async () => ({ files: [] })),
    streamForPortal: jest.fn(),
    listForVendor: jest.fn(),
    uploadForVendor: jest.fn(),
    streamForVendor: jest.fn(),
    streamByToken: jest.fn(async () => ({ stream: Readable.from([bytes]), size: bytes.length, type: 'application/pdf', inline: false, fileName: 'proof "x".pdf' })),
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [PodController, VendorPodController, PodPublicController],
      providers: [{ provide: PodService, useValue: svc }],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });

  const meta = (key: string, cls: object, method: string) =>
    Reflect.getMetadata(key, (cls as { prototype: Record<string, unknown> }).prototype[method] as object) ??
    Reflect.getMetadata(key, cls);

  it('write routes are Gifsy-only + rewards:manage_orders; read routes admit the client admin with rewards:read', () => {
    expect(meta(ROLES_KEY, PodController, 'upload')).toEqual(['GIFSY_ADMIN']);
    expect(meta(PERMISSION_KEY, PodController, 'upload')).toBe('rewards:manage_orders');
    expect(meta(ROLES_KEY, PodController, 'remove')).toEqual(['GIFSY_ADMIN']);
    expect(meta(PERMISSION_KEY, PodController, 'remove')).toBe('rewards:manage_orders');
    expect(meta(ROLES_KEY, PodController, 'list')).toEqual(['GIFSY_ADMIN', 'CLIENT_ADMIN']);
    expect(meta(PERMISSION_KEY, PodController, 'list')).toBe('rewards:read');
    expect(meta(ROLES_KEY, PodController, 'file')).toEqual(['GIFSY_ADMIN', 'CLIENT_ADMIN']);
    expect(meta(ROLES_KEY, VendorPodController, 'upload')).toEqual(['VENDOR']);
  });

  it('the public view is @Public + throttle-exempt like the sibling tokenized viewers', () => {
    expect(Reflect.getMetadata('isPublic', PodPublicController.prototype.view)).toBe(true);
    expect(Reflect.getMetadata('THROTTLER:SKIPdefault', PodPublicController.prototype.view)).toBe(true);
  });

  it('GET /pod/view: no-store, nosniff, no-referrer, noindex and a sanitised attachment name', async () => {
    const res = await request(app.getHttpServer()).get('/pod/view?token=t');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(res.headers['content-disposition']).toBe('attachment; filename="proof _x_.pdf"');
    expect(svc.streamByToken).toHaveBeenCalledWith('t');
  });

  it('file responses carry Content-Security-Policy: sandbox and name the download with the STORED type\'s extension', async () => {
    svc.streamByToken.mockImplementationOnce(async () => ({
      stream: Readable.from([bytes]), size: bytes.length, type: 'image/png', inline: true, fileName: 'invoice.html',
    }));
    const res = await request(app.getHttpServer()).get('/pod/view?token=t2');
    expect(res.headers['content-security-policy']).toBe('sandbox');
    expect(res.headers['content-disposition']).toBe('inline; filename="invoice.png"');
    svc.streamForPortal.mockImplementationOnce(async () => ({
      stream: Readable.from([bytes]), size: bytes.length, type: 'application/pdf', inline: false, fileName: 'x.svg',
    }));
    const authed = await request(app.getHttpServer()).get('/rewards/pod/p1/file');
    expect(authed.headers['content-security-policy']).toBe('sandbox');
    expect(authed.headers['content-disposition']).toBe('attachment; filename="x.pdf"');
  });

  it('upload: ONE file per request reaches the service; a 2nd file or an 11 MB file is refused by multer', async () => {
    const ok = await request(app.getHttpServer()).post('/rewards/orders/o-1/pod').attach('files', bytes, 'a.pdf');
    expect(ok.status).toBe(201);
    expect(ok.body).toEqual({ received: 1 });

    const two = await request(app.getHttpServer())
      .post('/rewards/orders/o-1/pod')
      .attach('files', bytes, 'a.pdf')
      .attach('files', bytes, 'b.pdf');
    expect(two.status).toBe(400);
    expect(JSON.stringify(two.body)).toMatch(/one file at a time/);

    const big = Buffer.alloc(11 * 1024 * 1024, 0x20);
    const tooBig = await request(app.getHttpServer()).post('/rewards/orders/o-1/pod').attach('files', big, 'big.pdf');
    expect(tooBig.status).toBe(413);
    expect(JSON.stringify(tooBig.body)).toMatch(/larger than 10 MB/);
  });
});
