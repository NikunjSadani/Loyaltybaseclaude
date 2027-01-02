/**
 * Spin-the-Wheel — campaign and gift images. They are shown to outlets, so their storage keys live under their own prefix:
 *
 *   spin-public/<clientId>/<campaignId>/<yyyy-mm>/<uuid>-<kind>.<ext>
 *
 * PAN photos and every other private wheel file must use a DIFFERENT prefix. Any route that serves images checks
 * `isSpinPublicImageKey` first, so it can never be made to serve a private file. The uploaded file name is never used.
 */
import { BadRequestException } from '@nestjs/common';
import { sniffFileType, type SniffedType } from '../../common/file-signature';
import { fileTooLargeMessage, MEDIA_UPLOAD_MAX_BYTES } from '../../common/upload-limits';

export const SPIN_PUBLIC_IMAGE_PREFIX = 'spin-public/';
export const SPIN_IMAGE_MAX_BYTES = MEDIA_UPLOAD_MAX_BYTES;
/** What a browser can show. */
export const SPIN_IMAGE_MIMES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** Campaign image slot → its key inside SpinCampaign.look. */
export const SPIN_LOOK_IMAGES = { logo: 'logoKey', background: 'backgroundKey' } as const;
export type SpinLookImageSlot = keyof typeof SPIN_LOOK_IMAGES;

export const spinImageFolder = (clientId: string, campaignId: string): string => `${SPIN_PUBLIC_IMAGE_PREFIX}${clientId}/${campaignId}`;

/** Is this a wheel image of this client (and campaign, when given)? */
export function isSpinPublicImageKey(key: unknown, clientId: string, campaignId?: string): key is string {
  if (typeof key !== 'string' || !/^[A-Za-z0-9/_.-]+$/.test(key) || key.includes('..') || key.includes('//')) return false;
  const parts = key.split('/');
  if (parts.length !== 5 || `${parts[0]}/` !== SPIN_PUBLIC_IMAGE_PREFIX) return false;
  return parts[1] === clientId && (campaignId === undefined || parts[2] === campaignId);
}

/** The real type, read from the bytes (the browser's claim is ignored), or a 400. */
export function checkSpinImage(file: Express.Multer.File | undefined): SniffedType {
  if (!file?.buffer?.length) throw new BadRequestException('Choose an image to upload.');
  if (file.buffer.length > SPIN_IMAGE_MAX_BYTES) throw new BadRequestException(fileTooLargeMessage(SPIN_IMAGE_MAX_BYTES));
  const type = sniffFileType(file.buffer);
  if (!type || !SPIN_IMAGE_MIMES.has(type.mime)) throw new BadRequestException('This file is not a usable image. Upload a PNG, JPG, WEBP or GIF.');
  return type;
}

/** Address the setup screens use in an <img>. */
export const setupImageUrl = (key: string | null | undefined): string | null => (key ? `/api/spin/setup/images?key=${encodeURIComponent(key)}` : null);
