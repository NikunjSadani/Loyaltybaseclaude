import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser, type JwtPayload } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { LimitedFileInterceptor } from '../common/upload-limits';
import { streamObjectResponse } from '../common/stream-object';
import { ProgramTermsService, type ProgramTermsStream } from './program-terms.service';
import { PROGRAM_TERMS_MAX_BYTES } from './program-terms.constants';

/**
 * Inline PDF response. `private, no-store` is set explicitly (on top of the global default) because Cloudflare once
 * edge-cached authenticated `/api` downloads and served them without a login (2026-12-03) — this route must never be
 * stored by a shared cache or reused across sessions. `nosniff` keeps the browser on application/pdf.
 */
export function sendPdfInline(res: Response, doc: ProgramTermsStream): StreamableFile {
  // Header-safe (ASCII) filename — the viewer's "download" button uses it.
  const name = doc.fileName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
  const disposition = `inline; filename="${name}"`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', disposition);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  return streamObjectResponse(res, { stream: doc.stream, size: doc.size }, { type: 'application/pdf', disposition });
}

/**
 * Gifsy console — programme T&C for ONE client (path :slug). GIFSY_ADMIN only (same owner-only posture as the help
 * console): reads need tenancy:read, the upload tenancy:write.
 */
@Controller('gifsy/clients/:slug/program-terms')
@Roles('GIFSY_ADMIN')
export class GifsyProgramTermsController {
  constructor(private readonly svc: ProgramTermsService) {}

  @Get()
  @RequirePermission('tenancy:read')
  list(@CurrentUser() user: JwtPayload, @Param('slug') slug: string) {
    return this.svc.adminList(user, slug);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('tenancy:write')
  @UseInterceptors(LimitedFileInterceptor('file', PROGRAM_TERMS_MAX_BYTES))
  upload(
    @CurrentUser() user: JwtPayload,
    @Param('slug') slug: string,
    @UploadedFile() file: Express.Multer.File,
    @Body('versionLabel') versionLabel: unknown,
  ) {
    return this.svc.upload(user, slug, file, versionLabel);
  }

  @Get(':id/file')
  @RequirePermission('tenancy:read')
  async view(
    @CurrentUser() user: JwtPayload,
    @Param('slug') slug: string,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return sendPdfInline(res, await this.svc.adminOpen(user, slug, id));
  }
}

/**
 * Members — the CALLER's own tenant's current programme T&C (tenant from the JWT, never from the request), so a user
 * can only ever read their own programme's terms. Any signed-in tenant user (sales rep on the KYC page, partner on the
 * profile, client admin). The PDF itself is opened through a short-lived SIGNED URL minted here on tap and served by
 * the existing tokenized `/api/help/media` route (HelpMediaService) — see PROGRAM_TERMS_TOKEN_TYP.
 */
@Controller('program-terms')
export class ProgramTermsController {
  constructor(private readonly svc: ProgramTermsService) {}

  @Get()
  current(@CurrentUser() user: JwtPayload) {
    return this.svc.memberCurrent(user);
  }

  @Post('view-url')
  @HttpCode(200)
  viewUrl(@CurrentUser() user: JwtPayload) {
    return this.svc.mintViewUrl(user);
  }
}
