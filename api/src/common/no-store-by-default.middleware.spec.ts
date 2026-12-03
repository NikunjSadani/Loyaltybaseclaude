import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CanActivate, Controller, Get, Header, INestApplication, Injectable, Res, StreamableFile, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import request from 'supertest';
import { noStoreByDefault } from './no-store-by-default.middleware';

@Injectable()
class DenyGuard implements CanActivate {
  canActivate(): boolean {
    throw new UnauthorizedException();
  }
}

@Controller()
class ProbeController {
  @Get('report.xlsx')
  xlsx() {
    return new StreamableFile(Buffer.from('PK'), { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  @Get('data')
  data() {
    return { ok: true };
  }

  @Get('asset')
  @Header('Cache-Control', 'public, max-age=31536000, immutable')
  asset() {
    return 'img';
  }

  /** The real download shape (exports, reports): passthrough response + StreamableFile, no own Cache-Control. */
  @Get('history.xlsx')
  history(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Content-Disposition', 'attachment; filename="history.xlsx"');
    return new StreamableFile(Buffer.from('PK'));
  }

  @Get('guarded.csv')
  @UseGuards(DenyGuard)
  @Header('Cache-Control', 'public, max-age=60')
  guarded() {
    return 'never';
  }

  @Get('photo')
  photo(@Res() res: Response) {
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send('photo');
  }
}

describe('noStoreByDefault (shared caches must never keep API responses)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
    app = mod.createNestApplication();
    app.use(noStoreByDefault);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('a file download whose URL ends in .xlsx is private, no-store (Cloudflare edge-cached these, 2026-12-03)', async () => {
    const res = await request(app.getHttpServer()).get('/report.xlsx');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('a plain JSON response is private, no-store', async () => {
    const res = await request(app.getHttpServer()).get('/data');
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('an error response is private, no-store', async () => {
    const res = await request(app.getHttpServer()).get('/missing.csv');
    expect(res.status).toBe(404);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('the real download shape (passthrough + StreamableFile) is private, no-store', async () => {
    const res = await request(app.getHttpServer()).get('/history.xlsx');
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('history.xlsx');
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('a guard refusal (401) is private, no-store — a route @Header never applies before the guard passes', async () => {
    const res = await request(app.getHttpServer()).get('/guarded.csv');
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('main.ts registers it as the FIRST middleware (before the body parsers, so their 400/413 carry it too)', () => {
    const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8');
    const at = main.indexOf('app.use(noStoreByDefault)');
    expect(at).toBeGreaterThan(-1);
    const jsonAt = main.search(/app\.use\(\s*json\(/);
    const urlAt = main.search(/app\.use\(\s*urlencoded\(/);
    expect(jsonAt).toBeGreaterThan(-1);
    expect(urlAt).toBeGreaterThan(-1);
    expect(at).toBeLessThan(jsonAt);
    expect(at).toBeLessThan(urlAt);
  });

  it('a handler that sets its own Cache-Control keeps it (@Header and res.setHeader)', async () => {
    expect((await request(app.getHttpServer()).get('/asset')).headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect((await request(app.getHttpServer()).get('/photo')).headers['cache-control']).toBe('private, max-age=300');
  });
});
