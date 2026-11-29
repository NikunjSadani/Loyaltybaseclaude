import type { Readable } from 'node:stream';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { StorageService } from '../storage/storage.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { platformWide } from '../common/tenant-scope';
import { sniffFileType } from '../common/file-signature';

/** Media types allowed to render inline; anything else is forced to a download. */
const INLINE_SAFE_MIME = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
]);

/** Guide reference images render inline in the editor / review dialog / rep sheet → browser-safe image types only. */
const GUIDE_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

/** Object-key tenant folder for all visibility media (photos + reference/sample images). */
const MEDIA_FOLDER_PREFIX = 'visibility-media/';

/** The uploader path segment (`u/<userId>`) of an owner-foldered sales upload; the id is reduced to safe key chars. */
export function uploaderSegment(userId: string): string {
  return `u/${String(userId ?? '').replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

/**
 * VisibilityMediaService — Visibility (POSM) media upload + auth-gated view, plus the
 * duplicate-photo hash primitives. Cloned from SchemeEnrollmentService's media path
 * (5 MB cap, magic-byte sniff, tenant-foldered key, auth-gated inline-safe stream) and
 * extended with per-image content hashing for the cross-outlet duplicate flag (D12-schema
 * sibling — schema model VisibilityImageHash).
 *
 * Injected by both Stream A (admin sample-image upload) and Stream B (capture upload +
 * dup-hash recording), so it lives in its own service.
 */
@Injectable()
export class VisibilityMediaService {
  constructor(private readonly storage: StorageService) {}

  // ───────────────────────────────────────────────────────────────────────────
  // Upload (magic-byte guarded) + auth-gated view
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Validate + store an uploaded image/PDF and return its stored object key. The
   * client mimetype is untrusted — the real type is derived from the leading bytes
   * (sniffFileType); the key is tenant-foldered so viewMedia can enforce tenant from
   * the path.
   */
  async uploadMedia(
    user: JwtPayload,
    file: Express.Multer.File,
    /**
     * Sales photo view (tenant-scoped): when true the key carries the uploader —
     * `visibility-media/<clientId>/u/<userId>/<YYYY-MM>/…` — so the media stream can prove a not-yet-submitted photo
     * is the caller's own. Only the sales capture upload of a tenant with salesPhotoViewLevels passes it; every other
     * upload keeps exactly today's key shape.
     */
    opts: {
      ownerFolder?: boolean;
      /**
       * Visibility GUIDE reference images: the key goes under `visibility-media/<clientId>/guide/<YYYY-MM>/<uuid>-guide.<ext>`
       * (the folder the guide grid validator and the media-access exception recognise). Images only (no PDF); the file
       * name is derived from the SNIFFED type so the key is always made of safe characters. Every other caller omits it
       * and keeps exactly today's key shape.
       */
      folder?: 'guide';
    } = {},
  ): Promise<{ key: string; fileUrl: string; mimeType: string; fileSizeBytes: number }> {
    if (!file) throw new BadRequestException('No file uploaded');
    if (!file.buffer?.length) throw new BadRequestException('Empty file');
    const MAX_BYTES = 5 * 1024 * 1024;
    if (file.size > MAX_BYTES || file.buffer.length > MAX_BYTES) {
      throw new BadRequestException('File too large (max 5 MB)');
    }

    const sniffed = sniffFileType(file.buffer);
    if (!sniffed) {
      throw new BadRequestException(
        opts.folder === 'guide'
          ? 'Unsupported or corrupt file. Upload a JPG, PNG, WEBP or GIF image.'
          : 'Unsupported or corrupt file. Upload a JPG, PNG, WEBP, GIF, or PDF.',
      );
    }

    if (opts.folder === 'guide') {
      if (!GUIDE_IMAGE_MIME.has(sniffed.mime)) {
        throw new BadRequestException('Reference images must be a JPG, PNG, WEBP or GIF image.');
      }
      const key = this.storage.generateKey(`${MEDIA_FOLDER_PREFIX}${user.clientId}/guide`, `guide.${sniffed.ext}`);
      const fileUrl = await this.storage.uploadFile(file.buffer, key, sniffed.mime);
      return { key, fileUrl, mimeType: sniffed.mime, fileSizeBytes: file.buffer.length };
    }

    const folder = opts.ownerFolder
      ? `${MEDIA_FOLDER_PREFIX}${user.clientId}/${uploaderSegment(user.sub)}`
      : `${MEDIA_FOLDER_PREFIX}${user.clientId}`;
    const key = this.storage.generateKey(folder, file.originalname || `capture.${sniffed.ext}`);
    const fileUrl = await this.storage.uploadFile(file.buffer, key, sniffed.mime);
    return { key, fileUrl, mimeType: sniffed.mime, fileSizeBytes: file.size };
  }

  /**
   * Auth-gated media stream. Mirrors the Scheme/KYC doc-view posture: a SAFE-mime
   * allowlist decides inline vs. attachment; tenant is enforced from the object key's
   * tenant folder (`visibility-media/<clientId>/…`) — a GIFSY_ADMIN is the cross-tenant
   * operator, every other caller is pinned to its own tenant. Any failure → bare 404.
   */
  async viewMedia(
    user: JwtPayload,
    key: string,
  ): Promise<{ stream: Readable; size: number; contentType: string; inline: boolean }> {
    const deny = () => new NotFoundException();
    if (!key || typeof key !== 'string' || !key.startsWith(MEDIA_FOLDER_PREFIX)) throw deny();

    const keyClientId = key.split('/')[1];
    if (!keyClientId) throw deny();
    // Un-assumed GIFSY reads any tenant; every other caller — incl. an ASSUMED
    // operator — is pinned to its (assumed) tenant folder.
    // Another tenant's photo → 403 (not 404) so the report's photo viewer page can say "You don't have access to
    // this photo" (2026-11-20). Decided from the key alone — storage is never touched, so it reveals nothing about
    // whether the object exists.
    if (!platformWide(user) && keyClientId !== user.clientId) {
      throw new ForbiddenException("You don't have access to this photo.");
    }

    const file = await this.storage.openBoundedObject(key);
    if (!file) throw deny();

    const rawMime = (file.contentType || '').toLowerCase();
    const inline = INLINE_SAFE_MIME.has(rawMime);
    return { stream: file.stream, size: file.size, contentType: inline ? rawMime : 'application/octet-stream', inline };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Duplicate-photo hashing (schema model VisibilityImageHash)
  // ───────────────────────────────────────────────────────────────────────────

  /** SHA-256 hex digest of a photo's raw bytes — the per-image content fingerprint. */
  computeImageHash(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
  }

  /**
   * Same SHA-256 fingerprint as computeImageHash, computed chunk-by-chunk from a stream
   * (identical digest for identical bytes). Returns null when the stream errors — the
   * caller skips that photo, matching the old "download failed → no hash" behaviour.
   */
  async computeImageHashFromStream(stream: Readable): Promise<string | null> {
    const h = createHash('sha256');
    try {
      for await (const chunk of stream) h.update(chunk as Buffer);
      return h.digest('hex');
    } catch {
      stream.destroy();
      return null;
    }
  }

  /**
   * Record this capture's image hashes and report which of them already appear on a
   * DIFFERENT capture within the same tenant (the duplicate-photo flag).
   *
   * The "seen elsewhere" check runs BEFORE the insert (and excludes this capture's own
   * captureId), so a resubmit re-recording the same photo does not flag itself. Runs
   * inside the caller's transaction (Stream B passes its submit `tx`). Hashes are
   * de-duplicated within the call; the insert is idempotent (skipDuplicates).
   */
  async recordImageHashes(
    tx: Prisma.TransactionClient,
    clientId: string,
    captureId: string,
    hashes: string[],
  ): Promise<{ dupHashes: string[] }> {
    const unique = [...new Set(hashes.filter((h) => typeof h === 'string' && h.length > 0))];
    if (unique.length === 0) return { dupHashes: [] };

    const existing = await tx.visibilityImageHash.findMany({
      where: { clientId, hash: { in: unique }, captureId: { not: captureId } },
      select: { hash: true },
    });
    const dupHashes = [...new Set(existing.map((r) => r.hash))];

    await tx.visibilityImageHash.createMany({
      data: unique.map((hash) => ({ clientId, captureId, hash })),
      skipDuplicates: true,
    });

    return { dupHashes };
  }
}
