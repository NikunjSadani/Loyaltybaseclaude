import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentUser, type JwtPayload } from '../common/decorators/current-user.decorator';
import { ExportsService, type VisibleKinds } from './exports.service';
import { ScratchOnlyClientsService } from '../scratch/scratch-only/scratch-only-clients.service';
import { scratchOnlyExportKinds } from '../scratch/scratch-only/scratch-only-exports';
import type { ExportList, ExportQueuedResponse, ExportRequestDto } from './exports.contract';
import { ScratchOnlyAllowed } from '../scratch/scratch-only/scratch-only-allowed.decorator';

/**
 * Downloads page API (platform/docs/plans/DOWNLOADS-PAGE.md). No @Roles here on purpose: every route is gated
 * PER KIND by ExportsService (the same roles/permission as the report's own endpoint), and the list only ever shows
 * the caller's own requests in their (assumed) tenant.
 *   POST admin/exports              {kind, params} → 202 ExportQueuedResponse (400 / 403 / 409 / 503)
 *   GET  admin/exports?cursor=      → ExportList (own, newest first)
 *   GET  admin/exports/:id          → ExportRequestDto
 *   GET  admin/exports/:id/download → the file, streamed from storage (404 cross-tenant, 409 not ready, 410 expired)
 */
@Controller('admin/exports')
export class ExportsController {
  constructor(
    private readonly exports: ExportsService,
    private readonly scratchOnly: ScratchOnlyClientsService,
  ) {}

  @Post()
  @HttpCode(202)
  create(@CurrentUser() user: JwtPayload, @Body() body: unknown, @Req() req: Request): Promise<ExportQueuedResponse> {
    const b = (body && typeof body === 'object' ? body : {}) as { kind?: unknown; params?: unknown };
    if (typeof b.kind !== 'string' || !b.kind.trim()) throw new BadRequestException('Choose which report to download.');
    if (b.params !== undefined && (b.params === null || typeof b.params !== 'object' || Array.isArray(b.params))) {
      throw new BadRequestException('Report filters must be an object.');
    }
    return this.exports.request(user, b.kind.trim(), b.params ?? {}, req);
  }

  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: Downloads page list + nav badge
  @ScratchOnlyAllowed()
  @Get()
  async list(@CurrentUser() user: JwtPayload, @Query('cursor') cursor?: string): Promise<ExportList> {
    return this.exports.list(user, typeof cursor === 'string' && cursor ? cursor : undefined, await this.visibleKinds(user));
  }

  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: Downloads page (status pre-check)
  @ScratchOnlyAllowed()
  @Get(':id')
  async get(@CurrentUser() user: JwtPayload, @Param('id') id: string): Promise<ExportRequestDto> {
    return this.exports.get(user, id, await this.visibleKinds(user));
  }

  // ⚠️ scratch-only allow-list (ScratchOnlyGuard, 2026-12-09) — called by: Downloads page (save file)
  @ScratchOnlyAllowed()
  @Get(':id/download')
  async download(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.exports.download(user, id, await this.visibleKinds(user));
  }

  /**
   * Scratch-only brand (non-Gifsy staff): the Downloads page shows ONLY scratch export kinds (security audit M3,
   * 2026-12-09); every other brand and Gifsy → no restriction. In-memory set — no extra DB read when fresh.
   */
  private async visibleKinds(user: JwtPayload): Promise<VisibleKinds> {
    const onlyKinds = await scratchOnlyExportKinds(user, this.scratchOnly);
    return onlyKinds ? { onlyKinds } : {};
  }
}
