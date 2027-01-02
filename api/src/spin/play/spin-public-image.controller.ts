import { Controller, Get, Headers, NotFoundException, Param, Res, type StreamableFile } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../../common/decorators/roles.decorator';
import { streamObjectResponse } from '../../common/stream-object';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { isSpinPublicImageKey, SPIN_IMAGE_MAX_BYTES, SPIN_IMAGE_MIMES } from '../setup/spin-images';
import { wheelSwitches } from './spin-actor';

/**
 * GET /v1/public/spin/images/spin-public/<clientId>/<campaignId>/<yyyy-mm>/<file> (browser: /api/public/spin/images/<key>).
 *
 * Campaign and gift images for outlets, who may not be signed in yet. The bucket is private and also holds PAN photos, so:
 *  - the key must have exactly the wheel-image shape and name the client of the HOST, checked before storage is touched.
 *    Each part is one path segment; an encoded slash or ".." is decoded first and then fails that check;
 *  - only picture types are served, as `inline` + `nosniff`;
 *  - everything else is the same bare 404, never cached.
 * The file name has a fresh uuid per upload, so the bytes behind one address never change and may be cached for good.
 */
@Public()
@SkipThrottle()
@Controller('public/spin/images')
export class SpinPublicImageController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  @Get(':root/:client/:campaign/:month/:file')
  async image(
    @Param() p: Record<'root' | 'client' | 'campaign' | 'month' | 'file', string>,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-tenant-slug') host?: string,
  ): Promise<StreamableFile> {
    res.setHeader('Cache-Control', 'private, no-store');
    const clientId = host?.trim();
    const parts = [p.root, p.client, p.campaign, p.month, p.file];
    const key = parts.join('/');
    if (!clientId || parts.includes('.') || !isSpinPublicImageKey(key, clientId)) throw new NotFoundException('Image not found.');
    // Unknown or switched-off client. A paused wheel still shows its logo.
    if (!(await wheelSwitches(this.prisma, clientId))) throw new NotFoundException('Image not found.');
    const obj = await this.storage.openBoundedObject(key, SPIN_IMAGE_MAX_BYTES);
    if (!obj || !SPIN_IMAGE_MIMES.has(obj.contentType)) {
      obj?.stream.destroy();
      throw new NotFoundException('Image not found.');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return streamObjectResponse(res, obj, { type: obj.contentType, disposition: 'inline' });
  }
}
