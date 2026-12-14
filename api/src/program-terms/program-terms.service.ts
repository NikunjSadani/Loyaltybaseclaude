import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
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
  PROGRAM_TERMS_FILE_ROUTE,
  PROGRAM_TERMS_MAX_BYTES,
  PROGRAM_TERMS_PREFIX,
} from './program-terms.constants';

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

/** Consent evidence text for a KYC consent given while `terms` was the current document. */
export function programTermsConsentText(terms: Pick<ProgramTermsDocument, 'id' | 'versionLabel' | 'originalName' | 'sha256'>): string {
  return `Programme Terms & Conditions ${terms.versionLabel} (${terms.originalName}; document ${terms.id}; sha256 ${terms.sha256})`;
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
  versionLabel: string;
  uploadedAt: Date;
  url: string;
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

    const dup = await this.prisma.programTermsDocument.findFirst({ where: { clientId, versionLabel: label }, select: { id: true } });
    if (dup) throw new ConflictException(`Version "${label}" already exists for this client. Use a new version label.`);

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
      await this.storage.deleteFile(key).catch((err: Error) => this.logger.warn(`program-terms: orphan ${key} not deleted: ${err.message}`));
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException(`Version "${label}" already exists for this client. Use a new version label.`);
      }
      throw e;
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
    return { terms: { versionLabel: row.versionLabel, uploadedAt: row.uploadedAt, url: PROGRAM_TERMS_FILE_ROUTE } };
  }

  /** GET /v1/program-terms/file — stream the caller's tenant's CURRENT document. 404 when none. */
  async memberOpen(user: JwtPayload): Promise<ProgramTermsStream> {
    const row = await currentProgramTerms(this.prisma, user?.clientId);
    if (!row) throw new NotFoundException('No programme terms have been published for this programme.');
    return this.open(row);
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
