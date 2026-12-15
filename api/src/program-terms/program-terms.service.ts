import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma, type ProgramTermsDocument } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { sniffFileType } from '../common/file-signature';
import {
  checkVersionLabel,
  displayFileName,
  PROGRAM_TERMS_AUDIT_ENTITY,
  PROGRAM_TERMS_CHANGED_MESSAGE,
  PROGRAM_TERMS_MAX_BYTES,
  PROGRAM_TERMS_PREFIX,
  PROGRAM_TERMS_TOKEN_TTL_SEC,
  PROGRAM_TERMS_TOKEN_TYP,
} from './program-terms.constants';
import { HELP_MEDIA_ROUTE } from '../help/help.constants';

/** Claims of the signed view token (verified by HelpMediaService on `/api/help/media`). */
export interface ProgramTermsTokenClaims {
  typ: typeof PROGRAM_TERMS_TOKEN_TYP;
  /** document id */
  sub: string;
  /** tenant */
  c: string;
}

/** The subset of PrismaService this module's read helper needs (lets KycService call it with its own client). */
type TermsReader = { programTermsDocument: { findFirst: PrismaService['programTermsDocument']['findFirst'] } };

/**
 * The tenant's CURRENT programme T&C document (newest upload), or null when the tenant has none. Exported so the
 * KYC consent write can cite the exact version without a module dependency.
 */
export async function currentProgramTerms(prisma: TermsReader, clientId: string | null | undefined): Promise<ProgramTermsDocument | null> {
  if (!clientId) return null;
  const row = await prisma.programTermsDocument.findFirst({
    where: { clientId },
    orderBy: [{ uploadedAt: 'desc' }, { id: 'desc' }],
  });
  return row ?? null;
}

/**
 * KYC consent gate: the document the page OFFERED (`displayedId`, null/undefined = no link was offered) must be the
 * tenant's CURRENT one. Mismatch (incl. a document exists but the page offered none, or the page offered one that has
 * since been replaced) → 409 with a plain message; the caller runs this BEFORE claiming the OTP, so it is not
 * consumed. No document + nothing shown → passes (legacy path, unchanged).
 */
export function assertDisplayedTermsCurrent(current: Pick<ProgramTermsDocument, 'id'> | null, displayedId: string | null | undefined): void {
  const shown = typeof displayedId === 'string' && displayedId !== '' ? displayedId : null;
  if ((current?.id ?? null) !== shown) throw new ConflictException(PROGRAM_TERMS_CHANGED_MESSAGE);
}

/**
 * Consent evidence text. Wording is deliberately "offered": the server can prove which document was CURRENT and
 * OFFERED on the consent page (the page sent its id and it matched), not that the owner opened or read it.
 */
export function programTermsConsentText(terms: Pick<ProgramTermsDocument, 'id' | 'versionLabel' | 'originalName' | 'sha256'>): string {
  return `Programme Terms & Conditions ${terms.versionLabel} offered at consent (${terms.originalName}; document ${terms.id}; sha256 ${terms.sha256})`;
}

/** Header-safe download name for the terms PDF: "<Client> Terms <label>.pdf" (ASCII, no quotes / slashes). */
export function programTermsDownloadName(clientName: string, versionLabel: string): string {
  const clean = (v: string) => v.replace(/[^\x20-\x7E]/g, '').replace(/["\\/:*?<>|;]/g, ' ').replace(/\s+/g, ' ').trim();
  const name = clean(`${clean(clientName) || 'Programme'} Terms ${clean(versionLabel)}`).slice(0, 100);
  return `${name || 'Terms'}.pdf`;
}

/** Console projection of one stored version. */
export interface ProgramTermsAdminView {
  id: string;
  versionLabel: string;
  originalName: string;
  sizeBytes: number;
  sha256: string;
  uploadedAt: Date;
  uploadedByName: string | null;
  /** Console-only view route for THIS version (GIFSY_ADMIN). */
  viewUrl: string;
}

/** Member projection — what the KYC page / partner profile need to render the link. */
export interface ProgramTermsMemberView {
  /** Sent back with the KYC consent so the record cites exactly the document offered. */
  id: string;
  versionLabel: string;
  uploadedAt: Date;
}

export interface ProgramTermsStream {
  stream: Readable;
  size: number;
  fileName: string;
}

@Injectable()
export class ProgramTermsService {
  private readonly logger = new Logger(ProgramTermsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  // ── Gifsy console (path tenant :slug) ─────────────────────────────────────────────────────────

  private assertGifsyAdmin(user: JwtPayload): void {
    // @Roles('GIFSY_ADMIN') guards the controller; defence-in-depth for direct service use (GIFSY_STAFF never).
    if (user?.role !== 'GIFSY_ADMIN') throw new ForbiddenException('Only a Gifsy Admin can manage programme terms.');
  }

  private async requireClient(slug: string): Promise<string> {
    const client = await this.prisma.client.findFirst({ where: { id: slug }, select: { id: true } });
    if (!client) throw new NotFoundException('Client not found');
    return client.id;
  }

  private async adminViews(rows: ProgramTermsDocument[], slug: string): Promise<ProgramTermsAdminView[]> {
    const ids = [...new Set(rows.map((r) => r.uploadedById))];
    const users = ids.length
      ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
      : [];
    const names = new Map(users.map((u) => [u.id, u.name]));
    return rows.map((r) => ({
      id: r.id,
      versionLabel: r.versionLabel,
      originalName: r.originalName,
      sizeBytes: r.sizeBytes,
      sha256: r.sha256,
      uploadedAt: r.uploadedAt,
      uploadedByName: names.get(r.uploadedById) ?? null,
      viewUrl: `/api/gifsy/clients/${encodeURIComponent(slug)}/program-terms/${encodeURIComponent(r.id)}/file`,
    }));
  }

  /** GET /v1/gifsy/clients/:slug/program-terms — current document + full history (newest first). */
  async adminList(user: JwtPayload, slug: string): Promise<{ current: ProgramTermsAdminView | null; history: ProgramTermsAdminView[] }> {
    this.assertGifsyAdmin(user);
    const clientId = await this.requireClient(slug);
    const rows = await this.prisma.programTermsDocument.findMany({
      where: { clientId },
      orderBy: [{ uploadedAt: 'desc' }, { id: 'desc' }],
      take: 100,
    });
    const history = await this.adminViews(rows, clientId);
    return { current: history[0] ?? null, history };
  }

  /**
   * POST /v1/gifsy/clients/:slug/program-terms (multipart `file` + `versionLabel`) — store a NEW version, which
   * becomes the tenant's current document. PDF only (magic-byte sniff — the browser-supplied type is ignored),
   * ≤ 10 MB, label unique per tenant. Every failure is a clear 400/409, never a silent skip. Audit-logged in the
   * same transaction as the insert; the object is removed again if the insert fails.
   */
  async upload(
    user: JwtPayload,
    slug: string,
    file: Express.Multer.File | undefined,
    rawLabel: unknown,
  ): Promise<{ current: ProgramTermsAdminView | null; history: ProgramTermsAdminView[] }> {
    this.assertGifsyAdmin(user);
    const clientId = await this.requireClient(slug);

    const checked = checkVersionLabel(rawLabel);
    if ('error' in checked) throw new BadRequestException(checked.error);
    const { label } = checked;

    if (!file || !file.buffer?.length) throw new BadRequestException('No file uploaded. Choose the PDF to upload.');
    if (file.size > PROGRAM_TERMS_MAX_BYTES || file.buffer.length > PROGRAM_TERMS_MAX_BYTES) {
      throw new BadRequestException('The PDF is too large — the limit is 10 MB.');
    }
    const sniffed = sniffFileType(file.buffer);
    if (!sniffed || sniffed.mime !== 'application/pdf') {
      throw new BadRequestException('Only PDF files are accepted (phones cannot open Word documents). Save the terms as PDF and upload again.');
    }

    // Case-insensitive: "V2" and "v2" are the same version to a reader / in a consent record. (The DB unique index is
    // case-sensitive — a racing V2/v2 pair from two admins at once is the only gap; uploads are owner-only.)
    const dup = await this.prisma.programTermsDocument.findFirst({
      where: { clientId, versionLabel: { equals: label, mode: 'insensitive' } },
      select: { versionLabel: true },
    });
    if (dup) throw new ConflictException(`Version "${dup.versionLabel}" already exists for this client. Use a new version label.`);

    const originalName = displayFileName(file.originalname);
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    const key = this.storage.generateKey(`${PROGRAM_TERMS_PREFIX}/${clientId}`, originalName);
    await this.storage.uploadFile(file.buffer, key, 'application/pdf');

    try {
      await this.prisma.$transaction(async (tx) => {
        const row = await tx.programTermsDocument.create({
          data: {
            clientId,
            versionLabel: label,
            fileKey: key,
            originalName,
            sizeBytes: file.buffer.length,
            sha256,
            uploadedById: user.sub,
          },
        });
        await tx.auditLog.create({
          data: {
            action: 'CREATE',
            entityType: PROGRAM_TERMS_AUDIT_ENTITY,
            entityId: row.id,
            actorId: user.sub,
            newValues: { versionLabel: label, fileKey: key, originalName, sizeBytes: file.buffer.length, sha256 },
            metadata: { slug: clientId },
          },
        });
      });
    } catch (e) {
      // Remove the stored object again; if THAT fails, say so in the response (not log-only).
      let warning = '';
      await this.storage.deleteFile(key).catch((err: Error) => {
        this.logger.warn(`program-terms: orphan ${key} not deleted: ${err.message}`);
        warning = ` Warning: the uploaded file could not be removed from storage (${key}) — please tell the tech team.`;
      });
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(`Version "${label}" already exists for this client. Use a new version label.${warning}`);
      }
      this.logger.error(`program-terms: upload for ${clientId} failed: ${(e as Error)?.message}`);
      throw new InternalServerErrorException(`The upload failed and nothing was saved — please try again.${warning}`);
    }
    return this.adminList(user, clientId);
  }

  /** GET /v1/gifsy/clients/:slug/program-terms/:id/file — any stored version of the PATH tenant (console "View"). */
  async adminOpen(user: JwtPayload, slug: string, id: string): Promise<ProgramTermsStream> {
    this.assertGifsyAdmin(user);
    const clientId = await this.requireClient(slug);
    const row = await this.prisma.programTermsDocument.findFirst({ where: { id, clientId } });
    if (!row) throw new NotFoundException('Document not found');
    return this.open(row);
  }

  // ── Members (caller's OWN tenant from the JWT — never a client-supplied tenant) ───────────────

  /** GET /v1/program-terms — the caller's tenant's current document, or null (no link is shown). */
  async memberCurrent(user: JwtPayload): Promise<{ terms: ProgramTermsMemberView | null }> {
    const row = await currentProgramTerms(this.prisma, user?.clientId);
    if (!row) return { terms: null };
    return { terms: { id: row.id, versionLabel: row.versionLabel, uploadedAt: row.uploadedAt } };
  }

  /**
   * POST /v1/program-terms/view-url — mint a SHORT-LIVED signed URL for the caller's tenant's CURRENT document
   * (`/api/help/media?token=…`, the existing public tokenized media route — see PROGRAM_TERMS_TOKEN_TYP). Called on
   * tap through the normal authenticated client, so an expired access cookie is silently refreshed first. 404 when
   * the tenant has no document.
   */
  async mintViewUrl(user: JwtPayload): Promise<{ url: string; id: string; versionLabel: string; expiresInSec: number }> {
    const row = await currentProgramTerms(this.prisma, user?.clientId);
    if (!row) throw new NotFoundException('No programme terms have been published for this programme.');
    const claims: ProgramTermsTokenClaims = { typ: PROGRAM_TERMS_TOKEN_TYP, sub: row.id, c: row.clientId };
    const token = this.jwt.sign(claims, { secret: this.config.get('JWT_SECRET'), expiresIn: PROGRAM_TERMS_TOKEN_TTL_SEC });
    return {
      url: `${HELP_MEDIA_ROUTE}?token=${encodeURIComponent(token)}`,
      id: row.id,
      versionLabel: row.versionLabel,
      expiresInSec: PROGRAM_TERMS_TOKEN_TTL_SEC,
    };
  }

  private async open(row: ProgramTermsDocument): Promise<ProgramTermsStream> {
    const obj = await this.storage.openBoundedObject(row.fileKey, PROGRAM_TERMS_MAX_BYTES);
    if (!obj) {
      this.logger.error(`program-terms: stored object missing/unreadable for ${row.clientId} ${row.versionLabel} (${row.fileKey})`);
      throw new NotFoundException('The terms document could not be loaded. Please try again later.');
    }
    return { stream: obj.stream, size: obj.size, fileName: row.originalName };
  }
}
