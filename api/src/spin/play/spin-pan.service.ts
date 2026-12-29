import { randomUUID } from 'node:crypto';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { sniffFileType } from '../../common/file-signature';
import { normalizeIdentityValue } from '../../common/partner-group.helper';
import { isReKycFlagSet, type ReKycFlags } from '../../common/rekyc-fields';
import { fileTooLargeMessage, MEDIA_UPLOAD_MAX_BYTES } from '../../common/upload-limits';
import { StorageService } from '../../storage/storage.service';
import { scrub, SpinRefusal } from './play-rules';

export const SPIN_PAN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
/** Never `spin-public/` (setup/spin-images.ts): no image route may ever reach these files. */
export const SPIN_PRIVATE_PREFIX = 'spin-private/';

const PHOTO_EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' };
/** A KYC card may also be a PDF or another scan format. */
const KYC_EXT: Record<string, string> = { ...PHOTO_EXT, 'application/pdf': 'pdf', 'image/gif': 'gif', 'image/tiff': 'tiff', 'image/bmp': 'bmp' };
const KYC_MAX_BYTES = 24 * 1024 * 1024;

export interface ApprovedPan {
  kycSubmissionId: string;
  panNumber: string;
  fileKey: string;
}
export type UsablePan = ApprovedPan & { ext: string; size: number };
export type SpinPanPhoto = { bytes: Buffer; mime: string; ext: string };

/** Every kind of private file of a claim: its folder, its form field, its name in messages, and whether it may be a PDF. */
const FILE_KINDS = {
  pan: { field: 'panPhoto', name: 'PAN card photo', pdf: false },
  other: { field: 'otherImage', name: 'other image', pdf: false },
  proof: { field: 'proof', name: 'proof', pdf: true },
} as const;
export type SpinPrivateFileKind = keyof typeof FILE_KINDS;

/** Where a claim's PAN number and PAN card file come from. Every stored file is the wheel's own copy. */
@Injectable()
export class SpinPanService {
  private readonly logger = new Logger(SpinPanService.name);

  constructor(private readonly storage: StorageService) {}

  /**
   * The PAN the outlet need not give again (§14.4): its LATEST KYC, whatever its state, must be APPROVED, with a PAN number
   * and a PAN card on file, and Gifsy must not have asked for the PAN again. Database only.
   */
  async approvedPan(db: Pick<Prisma.TransactionClient, 'outlet' | 'kycSubmission'>, clientId: string, outletId: string | null): Promise<ApprovedPan | null> {
    if (!outletId) return null;
    const outlet = await db.outlet.findFirst({
      where: { id: outletId, clientId, deletedAt: null },
      select: { partnerId: true, reKycFlags: true, partner: { select: { clientId: true, panNumber: true, deletedAt: true } } },
    });
    if (!outlet?.partnerId || !outlet.partner || outlet.partner.clientId !== clientId || outlet.partner.deletedAt) return null;
    if (isReKycFlagSet(outlet.reKycFlags as ReKycFlags, 'panNumber')) return null;
    const latest = await db.kycSubmission.findFirst({
      // Older submissions name only the partner. The PAN belongs to the partner, so they count too.
      where: { partnerId: outlet.partnerId, OR: [{ outletId }, { outletId: null }] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        status: true,
        documents: { where: { documentType: 'PAN_CARD', status: { not: 'REJECTED' } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { fileKey: true } },
      },
    });
    const panNumber = normalizeIdentityValue('pan', outlet.partner.panNumber);
    const fileKey = latest?.documents[0]?.fileKey;
    if (latest?.status !== 'APPROVED' || !panNumber || !SPIN_PAN.test(panNumber) || !fileKey) return null;
    return { kycSubmissionId: latest.id, panNumber, fileKey };
  }

  /** As above, and the file is really there. Used for the form AND the submission, so they cannot disagree about it. */
  async usablePan(db: Pick<Prisma.TransactionClient, 'outlet' | 'kycSubmission'>, clientId: string, outletId: string | null): Promise<UsablePan | null> {
    const pan = await this.approvedPan(db, clientId, outletId);
    const meta = pan && (await this.storage.statObject(pan.fileKey));
    const ext = meta && KYC_EXT[meta.contentType];
    return ext && meta.size > 0 && meta.size <= KYC_MAX_BYTES ? { ...pan, ext, size: meta.size } : null;
  }

  /** The photo's real type, read from its bytes, or a refusal. */
  checkPhoto(file: Express.Multer.File, kind: SpinPrivateFileKind = 'pan'): SpinPanPhoto {
    const { field, name, pdf } = FILE_KINDS[kind];
    const refused = (message: string) => new SpinRefusal(HttpStatus.BAD_REQUEST, kind === 'pan' ? 'PAN_PHOTO_INVALID' : 'FILE_INVALID', message, { field });
    if (file.buffer.length > MEDIA_UPLOAD_MAX_BYTES) throw refused(fileTooLargeMessage(MEDIA_UPLOAD_MAX_BYTES));
    const type = sniffFileType(file.buffer);
    const ext = type && (pdf && type.mime === 'application/pdf' ? 'pdf' : PHOTO_EXT[type.mime]);
    if (!type || !ext) throw refused(`The ${name} must be a JPG, PNG, WEBP or HEIC image${pdf ? ', or a PDF' : ''}.`);
    return { bytes: file.buffer, mime: type.mime, ext };
  }

  /** Stores a new private file and proves it is there before its key may go on a claim. */
  async store(where: { clientId: string; campaignId: string; winId: string }, source: SpinPanPhoto | UsablePan, kind: SpinPrivateFileKind = 'pan'): Promise<string> {
    const key = `${SPIN_PRIVATE_PREFIX}${where.clientId}/${where.campaignId}/${kind}/${where.winId}/${randomUUID()}.${source.ext}`;
    const size = 'bytes' in source ? source.bytes.length : source.size;
    try {
      if ('bytes' in source) await this.storage.uploadFile(source.bytes, key, source.mime);
      else await this.storage.copyFile(source.fileKey, key);
      const saved = await this.storage.statObject(key);
      if (saved?.size !== size) throw new Error('the stored file is missing or incomplete');
      return key;
    } catch (e) {
      this.logger.error(`${kind === 'pan' ? 'PAN card' : kind} file for win ${where.winId} was not stored: ${scrub(e)}`);
      // It may be there all the same, and nothing would ever point to it.
      await this.discard(key);
      throw new SpinRefusal(HttpStatus.BAD_GATEWAY, 'UPLOAD_FAILED', `The ${FILE_KINDS[kind].name} could not be saved, so nothing was ${kind === 'pan' ? 'submitted' : 'changed'}. Please try again.`);
    }
  }

  /** Removes a file `store` made that no claim uses. Never call it unless the claim was surely not saved. */
  async discard(key: string): Promise<void> {
    if (!key.startsWith(SPIN_PRIVATE_PREFIX)) throw new Error('Only wheel-owned files may be removed here');
    await this.storage.deleteFile(key).catch(() => this.logger.warn(`Unused wheel file ${key} was not removed.`));
  }
}
