// Programme T&C — API tests: route guards, upload validation (type / size / label / duplicate / audit / orphan
// cleanup), console list, member serving (tenant isolation from the JWT, inline PDF headers, no-store, 404 when none).
// Run: npx jest src/program-terms/program-terms.spec.ts --no-coverage --maxWorkers=2

import 'reflect-metadata';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, INestApplication, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import type { NextFunction, Request, Response } from 'express';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../common/decorators/require-permission.decorator';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { GifsyProgramTermsController, ProgramTermsController } from './program-terms.controller';
import { currentProgramTerms, programTermsConsentText, ProgramTermsService } from './program-terms.service';
import { checkVersionLabel, displayFileName, PROGRAM_TERMS_MAX_BYTES } from './program-terms.constants';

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
  };
  const svc = new ProgramTermsService(prisma as never, storage as never);
  return { prisma, storage, tx, svc };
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
    expect(r.get('isPublic', p.file)).toBeUndefined();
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
  it('programTermsConsentText cites label, id and hash', () => {
    expect(programTermsConsentText(row({ sha256: 'ff' }))).toBe('Programme Terms & Conditions V2 (Deoleo T&C.pdf; document ptd-1; sha256 ff)');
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
    expect(err.message).toMatch(/Only PDF/);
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

  it('a duplicate label for the same tenant → 409 before anything is stored', async () => {
    const d = makeDeps();
    d.prisma.programTermsDocument.findFirst.mockResolvedValueOnce({ id: 'old' });
    await expect(d.svc.upload(gifsy, 'deoleo', file(PDF), 'V2')).rejects.toBeInstanceOf(ConflictException);
    expect(d.prisma.programTermsDocument.findFirst.mock.calls[0][0].where).toEqual({ clientId: 'deoleo', versionLabel: 'V2' });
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

// ─── member serving over HTTP ────────────────────────────────────────────────────

describe('GET /program-terms[/file] (HTTP)', () => {
  let app: INestApplication;
  let d: ReturnType<typeof makeDeps>;
  let caller: JwtPayload;
  const docs: Record<string, ReturnType<typeof row>> = { deoleo: row() };

  beforeEach(async () => {
    d = makeDeps();
    caller = deoleoRep;
    d.prisma.programTermsDocument.findFirst.mockImplementation(async ({ where }: { where: { clientId: string } }) => docs[where.clientId] ?? null);
    d.storage.openBoundedObject.mockImplementation(async () => ({ stream: Readable.from([PDF]), size: PDF.length, contentType: 'application/pdf' }));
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

  it('metadata: the caller tenant with a document → version + same-origin file route', async () => {
    const res = await request(app.getHttpServer()).get('/program-terms');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ terms: { versionLabel: 'V2', uploadedAt: '2026-12-14T10:00:00.000Z', url: '/api/program-terms/file' } });
  });

  it('metadata: a tenant with NO document (Bajaj) → terms: null', async () => {
    caller = bajajPartner;
    const res = await request(app.getHttpServer()).get('/program-terms');
    expect(res.body).toEqual({ terms: null });
  });

  it('file: streams the PDF inline with application/pdf, private no-store, nosniff', async () => {
    const res = await request(app.getHttpServer()).get('/program-terms/file').buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/pdf/);
    expect(res.headers['content-disposition']).toMatch(/^inline; filename="Deoleo T&C\.pdf"$/);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect((res.body as Buffer).equals(PDF)).toBe(true);
    expect(d.storage.openBoundedObject).toHaveBeenCalledWith(docs.deoleo.fileKey, PROGRAM_TERMS_MAX_BYTES);
  });

  it('file: tenant isolation — a Bajaj user gets 404 (never Deoleo’s file), even with a ?clientId= hint', async () => {
    caller = bajajPartner;
    const res = await request(app.getHttpServer()).get('/program-terms/file?clientId=deoleo');
    expect(res.status).toBe(404);
    expect(d.storage.openBoundedObject).not.toHaveBeenCalled();
    expect(d.prisma.programTermsDocument.findFirst.mock.calls.every(([a]: [{ where: { clientId: string } }]) => a.where.clientId === 'bajaj')).toBe(true);
  });

  it('file: stored object missing → 404 (loud log), never a 500 with storage detail', async () => {
    d.storage.openBoundedObject.mockResolvedValueOnce(null);
    const res = await request(app.getHttpServer()).get('/program-terms/file');
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toMatch(/program-terms\//);
  });
});
