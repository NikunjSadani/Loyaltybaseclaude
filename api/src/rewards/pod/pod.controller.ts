import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Public, Roles } from '../../common/decorators/roles.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { streamObjectResponse } from '../../common/stream-object';
import { PodService, PodStream } from './pod.service';
import { PodFilesInterceptor } from './pod-upload.interceptor';
import { podContentDisposition } from './pod.helpers';

export class RemovePodDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/** Private POD bytes carry PII — never cached, never MIME-sniffed into something executable. */
function sendPod(res: Response, f: PodStream): StreamableFile {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Defence in depth against a polyglot: even if a browser rendered the bytes as a document, it would run in an opaque,
  // script-less origin — never the portal's.
  res.setHeader('Content-Security-Policy', 'sandbox');
  return streamObjectResponse(res, { stream: f.stream, size: f.size }, {
    type: f.type,
    // Name = sanitised base + the SNIFFED type's extension — never the uploader's extension.
    disposition: podContentDisposition(f.fileName, f.type, f.inline),
  });
}

/**
 * Portal POD routes (Redemption Orders / Gift Dispatch). The service decides the fine rules (operator vs client admin,
 * tenant scope, status, cap) — these decorators are the coarse floor:
 *  - write routes: @Roles('GIFSY_ADMIN') + rewards:manage_orders (GIFSY_STAFF reaches them only with that grant);
 *  - read routes:  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN') + rewards:read (the service then requires manage_orders for
 *    staff, and pins a client admin to its own tenant).
 */
@Controller('rewards')
export class PodController {
  constructor(private readonly pods: PodService) {}

  @Get('orders/:id/pod')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('rewards:read')
  list(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.pods.listForPortal(user, id);
  }

  @Post('orders/:id/pod')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('rewards:manage_orders')
  @UseInterceptors(PodFilesInterceptor())
  upload(@CurrentUser() user: JwtPayload, @Param('id') id: string, @UploadedFiles() files: Express.Multer.File[]) {
    return this.pods.uploadForPortal(user, id, files);
  }

  @Delete('orders/:id/pod/:podId')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('rewards:manage_orders')
  remove(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Param('podId') podId: string,
    @Body() dto: RemovePodDto,
  ) {
    return this.pods.remove(user, id, podId, dto?.reason);
  }

  @Get('pod/:podId/file')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('rewards:read')
  async file(
    @CurrentUser() user: JwtPayload,
    @Param('podId') podId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return sendPod(res, await this.pods.streamForPortal(user, podId));
  }
}

/** Vendor portal POD routes — /v1/vendor/... (@Roles('VENDOR'); the service hard-scopes to the vendor's own orders). */
@Controller('vendor')
@Roles('VENDOR')
export class VendorPodController {
  constructor(private readonly pods: PodService) {}

  @Get('orders/:id/pod')
  list(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.pods.listForVendor(user, id);
  }

  @Post('orders/:id/pod')
  @UseInterceptors(PodFilesInterceptor())
  upload(@CurrentUser() user: JwtPayload, @Param('id') id: string, @UploadedFiles() files: Express.Multer.File[]) {
    return this.pods.uploadForVendor(user, id, files);
  }

  @Get('pod/:podId/file')
  async file(
    @CurrentUser() user: JwtPayload,
    @Param('podId') podId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return sendPod(res, await this.pods.streamForVendor(user, podId));
  }
}

/**
 * GET /v1/pod/view?token=<jwt> — PUBLIC 15-day link from the Excel (owner decision: no login; anyone holding the file
 * can open it). The token is the SOLE authority for exactly one file; any failure → bare 404.
 *
 * @SkipThrottle — consistent with the sibling tokenized viewers (kyc documents/view, schemes media/view, help media):
 * each request is authorised by an HS256-signed, expiring, single-object token, and a bad token is refused after one
 * local signature check (no database read), so throttling adds no protection but would break a reviewer opening many
 * links through one office IP.
 */
@Controller('pod')
export class PodPublicController {
  constructor(private readonly pods: PodService) {}

  @Public()
  @SkipThrottle()
  @Get('view')
  async view(@Query('token') token: string, @Res({ passthrough: true }) res: Response): Promise<StreamableFile> {
    const f = await this.pods.streamByToken(token);
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return sendPod(res, f);
  }
}
