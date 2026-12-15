// Programme T&C — API tests: route guards, upload validation (type / size / label / case-insensitive duplicate /
// audit / orphan cleanup + warning), console list, member metadata + signed view URL (tenant from the JWT), the signed
// token served by the Help-media route (inline PDF headers, no-store, tenant-bound, 404s), consent gate helper.
// Run: npx jest src/program-terms/program-terms.spec.ts --no-coverage --maxWorkers=2

import 'reflect-metadata';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, INestApplication, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import type { NextFunction, Request, Response } from 'express';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { GifsyProgramTermsController, ProgramTermsController } from './program-terms.controller';
import { assertDisplayedTermsCurrent, currentProgramTerms, programTermsConsentText, programTermsDownloadName, ProgramTermsService } from './program-terms.service';
import { checkVersionLabel, displayFileName, PROGRAM_TERMS_CHANGED_MESSAGE, PROGRAM_TERMS_MAX_BYTES } from './program-terms.constants';
import { HelpMediaController } from '../help/help.controller';
import { HelpMediaService } from '../help/help-media.service';
import { HelpMediaLimiter } from '../help/help-media-limiter';

const SECRET = 'program-terms-test-secret';

jest.setTimeout(30_000);

const gifsy: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '', name: 'Op' };
const staff: JwtPayload = { sub: 'st1', role: 'GIFSY_STAFF', clientId: 'deoleo', phone: '', name: 'Staff', assumed: true };
const deoleoRep: JwtPayload = { sub: 's1', role: 'SALES_ISR', clientId: 'deoleo', phone: '9000000001', name: 'Rep' };
const bajajPartner: JwtPayload = { sub: 'p1', role: 'WHOLESALER', clientId: 'bajaj', phone: '9000000002', name: 'P' };

const PDF = Buffer.from('%PDF-1.7\n1 0 obj << >> endobj\n%%EOF\n', 'latin1');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const DOCX = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0x06, 0, 0, 0, 0x21, 0, 0, 0, 0, 0]);

function file(buf: Buffer, name = 'Deoleo T&C.pdf'): Express.Multer.File {
  return { buffer: buf, size: buf.length, originalname: name, mimetype: 'application/pdf' } as Express.Multer.File;
}

function row(over: Record<string, unknown> = {}) {
  return {
    id: 'ptd-1',
    clientId: 'deoleo',
    versionLabel: 'V2',
    fileKey: 'program-terms/deoleo/2026-12/uuid-Deoleo_T_C.pdf',
    originalName: 'Deoleo T&C.pdf',
    sizeBytes: PDF.length,
    sha256: 'h',
    uploadedById: 'g1',
    uploadedAt: new Date('2026-12-14T10:00:00Z'),
    ...over,
  };
}

function makeDeps() {
  const tx = {
    programTermsDocument: { create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'new', uploadedAt: new Date(), ...data })) },
    auditLog: { create: jest.fn() },
  };
  const prisma = {
    client: { findFirst: jest.fn(async ({ where }: { where: { id: string } }) => (['deoleo', 'bajaj'].includes(where.id) ? { id: where.id } : null)) },
    programTermsDocument: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    user: { findMany: jest.fn().mockResolvedValue([{ id: 'g1', name: 'Gifsy Op' }]) },
    auditLog: { create: jest.fn() },
    $transaction: jest.fn(async (cb: (t: typeof tx) => unknown) => cb(tx)),
  };
  const storage = {
    generateKey: jest.fn((folder: string, name: string) => `${folder}/2026-12/uuid-${name.replace(/[^a-zA-Z0-9-_.]/g, '_')}`),
    uploadFile: jest.fn().mockResolvedValue('url'),
    deleteFile: jest.fn().mockResolvedValue(undefined),
    openBoundedObject: jest.fn(),
    statObject: jest.fn(),
    openReadStream: jest.fn(),
  };
  const config = { get: (k: string) => (k === 'JWT_SECRET' ? SECRET : undefined) } as unknown as ConfigService;
  const jwt = new JwtService({ secret: SECRET });
  const svc = new ProgramTermsService(prisma as never, storage as never, jwt, config);
  const media = new HelpMediaService(jwt, config, prisma as never, storage as never, {} as never);
  return { prisma, storage, tx, svc, jwt, media };
}

// ─── route metadata ──────────────────────────────────────────────────────────────

describe('guards (route metadata)', () => {
  const r = new Reflector();
  it('console controller is GIFSY_ADMIN-only; reads tenancy:read, upload tenancy:write', () => {
    expect(r.get(ROLES_KEY, GifsyProgramTermsController)).toEqual(['GIFSY_ADMIN']);
    const p = GifsyProgramTermsController.prototype;
    expect(r.get(PERMISSION_KEY, p.list)).toBe('tenancy:read');
    expect(r.get(PERMISSION_KEY, p.view)).toBe('tenancy:read');
    expect(r.get(PERMISSION_KEY, p.upload)).toBe('tenancy:write');
  });
  it('member routes are authenticated (not @Public) and carry no client-supplied tenant parameter', () => {
    const p = ProgramTermsController.prototype;
    expect(r.get('isPublic', p.current)).toBeUndefined();
    expect(r.get('isPublic', p.viewUrl)).toBeUndefined();
    expect(r.get('isPublic', ProgramTermsController)).toBeUndefined();
  });
});

// ─── helpers ─────────────────────────────────────────────────────────────────────

describe('helpers', () => {
  it('checkVersionLabel trims, collapses spaces and validates', () => {
    expect(checkVersionLabel('  V2 ')).toEqual({ label: 'V2' });
    expect(checkVersionLabel('Dec  2026')).toEqual({ label: 'Dec 2026' });
    expect('error' in checkVersionLabel('')).toBe(true);
    expect('error' in checkVersionLabel(undefined)).toBe(true);
    expect('error' in checkVersionLabel('x'.repeat(21))).toBe(true);
    expect('error' in checkVersionLabel('<script>')).toBe(true);
  });
  it('displayFileName always ends .pdf and strips header-breaking chars', () => {
    expect(displayFileName('Terms.docx.pdf')).toBe('Terms.docx.pdf');
    expect(displayFileName('a"b\r\n.pdf')).toBe('a b.pdf');
    expect(displayFileName('')).toBe('terms-and-conditions.pdf');
  });
  it('currentProgramTerms → newest row for THAT tenant only; null without a tenant', async () => {
    const { prisma } = makeDeps();
    prisma.programTermsDocument.findFirst.mockResolvedValueOnce(row());
    expect(await currentProgramTerms(prisma as never, 'deoleo')).toEqual(row());
    expect(prisma.programTermsDocument.findFirst.mock.calls[0][0]).toEqual({
      where: { clientId: 'deoleo' },
      orderBy: [{ uploadedAt: 'desc' }, { id: 'desc' }],
    });
    expect(await currentProgramTerms(prisma as never, '')).toBeNull();
    expect(prisma.programTermsDocument.findFirst).toHaveBeenCalledTimes(1);
  });
  it('assertDisplayedTermsCurrent: shown id must equal the current doc id (null = nothing shown)', () => {
    expect(() => assertDisplayedTermsCurrent(null, undefined)).not.toThrow();
    expect(() => assertDisplayedTermsCurrent(null, null)).not.toThrow();
    expect(() => assertDisplayedTermsCurrent({ id: 'a' }, 'a')).not.toThrow();
    for (const [cur, shown] of [[{ id: 'a' }, undefined], [{ id: 'a' }, null], [{ id: 'b' }, 'a'], [null, 'a']] as const) {
      let err: unknown;
      try { assertDisplayedTermsCurrent(cur, shown); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as Error).message).toBe(PROGRAM_TERMS_CHANGED_MESSAGE);
    }
  });

  it('programTermsConsentText cites label, id and hash', () => {
    expect(programTermsConsentText(row({ sha256: 'ff' }))).toBe('Programme Terms & Conditions V2 offered at consent (Deoleo T&C.pdf; document ptd-1; sha256 ff)');
  });

  it('programTermsDownloadName is "<Client> Terms <label>.pdf", ASCII and header-safe', () => {
    expect(programTermsDownloadName('Deoleo', 'V2')).toBe('Deoleo Terms V2.pdf');
    expect(programTermsDownloadName('Bajaj "Consumer"/Care', 'v1.0')).toBe('Bajaj Consumer Care Terms v1.0.pdf');
    expect(programTermsDownloadName('Café\r\n', 'V3')).toBe('Caf Terms V3.pdf');
    expect(programTermsDownloadName('', 'V1')).toBe('Programme Terms V1.pdf');
  });
});

// ─── console upload ──────────────────────────────────────────────────────────────

describe('ProgramTermsService.upload', () => {
  it('stores a PDF under the tenant folder, records label/sha256/size/uploader, audits, returns the new current', async () => {
    const d = makeDeps();
    d.prisma.programTermsDocument.findMany.mockImplementation(async () => [row({ id: 'new', versionLabel: 'V2' })]);
    const out = await d.svc.upload(gifsy, 'deoleo', file(PDF), ' V2 ');
    expect(d.storage.uploadFile).toHaveBeenCalledWith(PDF, expect.stringMatching(/^program-terms\/deoleo\//), 'application/pdf');
    const data = d.tx.programTermsDocument.create.mock.calls[0][0].data;
    expect(data).toEqual(expect.objectContaining({
      clientId: 'deoleo',
      versionLabel: 'V2',
      originalName: 'Deoleo T&C.pdf',
      sizeBytes: PDF.length,
      sha256: createHash('sha256').update(PDF).digest('hex'),
      uploadedById: 'g1',
    }));
    expect(d.tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'CREATE', entityType: 'ProgramTermsDocument', actorId: 'g1' }) });
    expect(out.current?.versionLabel).toBe('V2');
    expect(out.current?.viewUrl).toBe('/api/gifsy/clients/deoleo/program-terms/new/file');
    expect(out.current?.uploadedByName).toBe('Gifsy Op');
  });

  it.each([
    ['PNG image', PNG],
    ['Word .docx (zip)', DOCX],
    ['text labelled .pdf', Buffer.from('hello, not a pdf')],
  ])('rejects a non-PDF (%s) with a clear 400 and stores nothing', async (_n, buf) => {
    const d = makeDeps();
    const err = await d.svc.upload(gifsy, 'deoleo', file(buf as Buffer), 'V2').catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    // Generic + true for every non-PDF (an image is not a "Word document").
    expect(err.message).toBe('Only PDF files are accepted — please upload the terms as a PDF.');
    expect(err.message).not.toMatch(/Word/);
    expect(d.storage.uploadFile).not.toHaveBeenCalled();
  });

  it('rejects an empty upload, a missing file and an over-size file', async () => {
    const d = makeDeps();
    await expect(d.svc.upload(gifsy, 'deoleo', undefined, 'V2')).rejects.toThrow(/No file uploaded/);
    await expect(d.svc.upload(gifsy, 'deoleo', file(Buffer.alloc(0)), 'V2')).rejects.toThrow(/No file uploaded/);
    const big = Buffer.concat([PDF, Buffer.alloc(PROGRAM_TERMS_MAX_BYTES)]);
    await expect(d.svc.upload(gifsy, 'deoleo', file(big), 'V2')).rejects.toThrow(/too large/);
    expect(d.storage.uploadFile).not.toHaveBeenCalled();
  });

  it('rejects a missing / invalid version label', async () => {
    const d = makeDeps();
    await expect(d.svc.upload(gifsy, 'deoleo', file(PDF), '')).rejects.toThrow(/version label/);
    await expect(d.svc.upload(gifsy, 'deoleo', file(PDF), 'v<2>')).rejects.toThrow(BadRequestException);
    expect(d.storage.uploadFile).not.toHaveBeenCalled();
  });

  it('a duplicate label for the same tenant (case-insensitive: v2 vs V2) → 409 before anything is stored', async () => {
    const d = makeDeps();
    d.prisma.programTermsDocument.findFirst.mockResolvedValueOnce({ versionLabel: 'V2' });
    const err = await d.svc.upload(gifsy, 'deoleo', file(PDF), 'v2').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toMatch(/"V2" already exists/);
    expect(d.prisma.programTermsDocument.findFirst.mock.calls[0][0].where).toEqual({
      clientId: 'deoleo', versionLabel: { equals: 'v2', mode: 'insensitive' },
    });
    expect(d.storage.uploadFile).not.toHaveBeenCalled();
  });

  it('a racing duplicate (P2002 on insert) → 409 and the uploaded object is deleted', async () => {
    const d = makeDeps();
    d.tx.programTermsDocument.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
    );
    await expect(d.svc.upload(gifsy, 'deoleo', file(PDF), 'V2')).rejects.toBeInstanceOf(ConflictException);
    expect(d.storage.deleteFile).toHaveBeenCalledWith(d.storage.uploadFile.mock.calls[0][1]);
  });

  it('a failed insert whose orphan clean-up ALSO fails → the error response carries a warning (not log-only)', async () => {
    const d = makeDeps();
    d.tx.programTermsDocument.create.mockRejectedValueOnce(new Error('db down'));
    d.storage.deleteFile.mockRejectedValueOnce(new Error('gcs down'));
    const err = await d.svc.upload(gifsy, 'deoleo', file(PDF), 'V2').catch((e) => e);
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect(err.message).toMatch(/nothing was saved/);
    expect(err.message).toMatch(/Warning: the uploaded file could not be removed from storage \(program-terms\/deoleo\//);
    expect(err.message).not.toMatch(/db down/);
  });

  it('unknown client → 404; non-GIFSY_ADMIN (incl. GIFSY_STAFF) → 403', async () => {
    const d = makeDeps();
    await expect(d.svc.upload(gifsy, 'nope', file(PDF), 'V2')).rejects.toBeInstanceOf(NotFoundException);
    await expect(d.svc.upload(staff, 'deoleo', file(PDF), 'V2')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(d.svc.adminList(deoleoRep, 'deoleo')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('adminList → newest first as current + full history, scoped to the path tenant', async () => {
    const d = makeDeps();
    d.prisma.programTermsDocument.findMany.mockResolvedValueOnce([row({ id: 'b', versionLabel: 'V2' }), row({ id: 'a', versionLabel: 'V1' })]);
    const out = await d.svc.adminList(gifsy, 'deoleo');
    expect(d.prisma.programTermsDocument.findMany.mock.calls[0][0].where).toEqual({ clientId: 'deoleo' });
    expect(out.current?.id).toBe('b');
    expect(out.history.map((h) => h.versionLabel)).toEqual(['V2', 'V1']);
  });

  it('adminOpen only opens a version that belongs to the PATH tenant', async () => {
    const d = makeDeps();
    await expect(d.svc.adminOpen(gifsy, 'bajaj', 'ptd-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(d.prisma.programTermsDocument.findFirst.mock.calls[0][0].where).toEqual({ id: 'ptd-1', clientId: 'bajaj' });
  });
});

// ─── member metadata + signed view URL over HTTP ──────────────────────────────────

describe('GET /program-terms · POST /program-terms/view-url (HTTP)', () => {
  let app: INestApplication;
  let d: ReturnType<typeof makeDeps>;
  let caller: JwtPayload;
  const docs: Record<string, ReturnType<typeof row>> = { deoleo: row() };

  beforeEach(async () => {
    d = makeDeps();
    caller = deoleoRep;
    d.prisma.programTermsDocument.findFirst.mockImplementation(async ({ where }: { where: { clientId: string } }) => docs[where.clientId] ?? null);
    const mod = await Test.createTestingModule({
      controllers: [ProgramTermsController],
      providers: [{ provide: ProgramTermsService, useValue: d.svc }],
    }).compile();
    app = mod.createNestApplication();
    // Stand-in for JwtAuthGuard: the tenant comes ONLY from the authenticated user.
    app.use((req: Request & { user?: JwtPayload }, _res: Response, next: NextFunction) => { req.user = caller; next(); });
    await app.init();
  });
  afterEach(async () => { await app.close(); });

  it('metadata: the caller tenant with a document → id + version (no file URL)', async () => {
    const res = await request(app.getHttpServer()).get('/program-terms');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ terms: { id: 'ptd-1', versionLabel: 'V2', uploadedAt: '2026-12-14T10:00:00.000Z' } });
  });

  it('metadata: a tenant with NO document (Bajaj) → terms: null', async () => {
    caller = bajajPartner;
    const res = await request(app.getHttpServer()).get('/program-terms');
    expect(res.body).toEqual({ terms: null });
  });

  it('view-url: mints a short-lived signed /api/help/media URL bound to the caller tenant + current document', async () => {
    const res = await request(app.getHttpServer()).post('/program-terms/view-url');
    expect(res.status).toBe(200);
    expect(res.body.id).toBe('ptd-1');
    expect(res.body.url).toMatch(/^\/api\/help\/media\?token=/);
    const token = decodeURIComponent(res.body.url.split('token=')[1]);
    const claims = d.jwt.verify(token, { secret: SECRET });
    expect(claims).toEqual(expect.objectContaining({ typ: 'programterms', sub: 'ptd-1', c: 'deoleo' }));
    expect(claims.exp - claims.iat).toBe(15 * 60);
  });

  it('view-url: tenant isolation — a Bajaj user (no document) gets 404, even with a ?clientId= hint', async () => {
    caller = bajajPartner;
    const res = await request(app.getHttpServer()).post('/program-terms/view-url?clientId=deoleo');
    expect(res.status).toBe(404);
    expect(d.prisma.programTermsDocument.findFirst.mock.calls.every(([a]: [{ where: { clientId: string } }]) => a.where.clientId === 'bajaj')).toBe(true);
  });
});

// ─── the signed token, served by the existing public Help-media route ─────────────

describe('GET /help/media?token=<programterms> (HTTP)', () => {
  let app: INestApplication;
  let d: ReturnType<typeof makeDeps>;

  beforeEach(async () => {
    d = makeDeps();
    d.prisma.programTermsDocument.findFirst.mockImplementation(async ({ where }: { where: { id?: string; clientId: string } }) =>
      where.id === 'ptd-1' && where.clientId === 'deoleo' ? { fileKey: row().fileKey, versionLabel: 'V2' } : null);
    d.prisma.client.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'deoleo' ? { id: 'deoleo', branding: { displayName: 'Deoleo' } } : null);
    d.storage.statObject.mockResolvedValue({ size: PDF.length, contentType: 'application/octet-stream' });
    d.storage.openReadStream.mockImplementation((_k: string, r?: { start: number; end: number }) =>
      Readable.from([r ? PDF.subarray(r.start, r.end + 1) : PDF]));
    const mod = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
      controllers: [HelpMediaController],
      providers: [{ provide: HelpMediaService, useValue: d.media }, { provide: HelpMediaLimiter, useValue: new HelpMediaLimiter() }],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterEach(async () => { await app.close(); });

  const sign = (claims: Record<string, unknown>, expiresIn = 900) => d.jwt.sign(claims, { secret: SECRET, expiresIn });
  const get = (token: string) => request(app.getHttpServer()).get(`/help/media?token=${encodeURIComponent(token)}`).buffer(true).parse((r, cb) => {
    const chunks: Buffer[] = [];
    r.on('data', (c: Buffer) => chunks.push(c));
    r.on('end', () => cb(null, Buffer.concat(chunks)));
  });

  it('streams the PDF inline: application/pdf, private no-store, nosniff — no session needed', async () => {
    // mintViewUrl reads the tenant's current document first:
    d.prisma.programTermsDocument.findFirst.mockImplementationOnce(async () => row());
    const minted = await d.svc.mintViewUrl(deoleoRep);
    const res = await get(decodeURIComponent(minted.url.split('token=')[1]));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/pdf/);
    // a real file name (not "media") when saved from the viewer; client display name from branding, else the slug
    expect(res.headers['content-disposition']).toBe('inline; filename="Deoleo Terms V2.pdf"');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect((res.body as Buffer).equals(PDF)).toBe(true);
  });

  it('supports Range (PDF viewers load progressively)', async () => {
    const res = await get(sign({ typ: 'programterms', sub: 'ptd-1', c: 'deoleo' })).set('Range', 'bytes=0-3');
    expect(res.status).toBe(206);
    expect((res.body as Buffer).toString('latin1')).toBe('%PDF');
  });

  it.each([
    ['another tenant in the token', { typ: 'programterms', sub: 'ptd-1', c: 'bajaj' }],
    ['unknown document', { typ: 'programterms', sub: 'nope', c: 'deoleo' }],
    ['missing claims', { typ: 'programterms' }],
  ])('→ bare 404: %s', async (_n, claims) => {
    const res = await get(sign(claims));
    expect(res.status).toBe(404);
    expect(d.storage.openReadStream).not.toHaveBeenCalled();
  });

  it('→ 404 for an expired token, a token signed with another secret, and a stored object over the cap', async () => {
    expect((await get(sign({ typ: 'programterms', sub: 'ptd-1', c: 'deoleo' }, -10))).status).toBe(404);
    expect((await get(new JwtService({ secret: 'other' }).sign({ typ: 'programterms', sub: 'ptd-1', c: 'deoleo' }))).status).toBe(404);
    d.storage.statObject.mockResolvedValueOnce({ size: PROGRAM_TERMS_MAX_BYTES + 1, contentType: 'application/pdf' });
    expect((await get(sign({ typ: 'programterms', sub: 'ptd-1', c: 'deoleo' }))).status).toBe(404);
  });
});
