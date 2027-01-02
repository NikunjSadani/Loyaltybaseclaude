/**
 * Spin-the-Wheel — the winner's PAN card photo (SPIN-WHEEL-MODULE-PLAN.md §10). Gifsy admin only.
 *
 * 1. `createLink` records the view (SpinChange PAN_PHOTO_VIEW), THEN returns a link. No record, no link.
 * 2. `open` serves the photo for that link. The link works for two minutes, for the same login and client only.
 *
 * The link is signed by us, not by the storage provider: provider-signed links do not work reliably in our hosting
 * (see StorageService.downloadAsDataUrl), and one of those would open for anyone who got hold of it.
 */
import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService, type StoredObjectStream } from '../../storage/storage.service';
import type { SpinChangeAction, SpinChangeEntity } from '../core';
import { spinWrite } from '../setup/spin-write';
import { SpinResultsService } from './spin-results.service';

export const PAN_PHOTO_LINK_SECONDS = 120;
const TOKEN_TYPE = 'spin-pan-photo';
/** Shown in the page. Anything else is sent as a plain download, so it can never run in the browser. */
const VIEWABLE = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);

/** No `sub` claim, so it can never be read as a login token. */
interface PanPhotoClaims { typ: string; win: string; clientId: string; by: string }

@Injectable()
export class SpinPanPhotoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly results: SpinResultsService,
    private readonly storage: StorageService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  private async find(user: JwtPayload, winId: string, campaignId?: string) {
    const { scope, win } = await this.results.winForPanPhoto(user, winId, campaignId);
    if (scope.kind !== 'GIFSY') throw new ForbiddenException('Only a Gifsy admin can open PAN photos.');
    if (!win) throw new NotFoundException('Winner not found.');
    if (!win.panImageKey) throw new NotFoundException('There is no PAN photo for this winner.');
    return { scope, win: { ...win, panImageKey: win.panImageKey } };
  }

  async createLink(user: JwtPayload, campaignId: string, winId: string): Promise<{ url: string; expiresAt: Date }> {
    const { scope, win } = await this.find(user, winId, campaignId);
    const data = {
      clientId: scope.clientId,
      campaignId,
      action: 'PAN_PHOTO_VIEW' satisfies SpinChangeAction,
      entityType: 'WIN' satisfies SpinChangeEntity,
      entityId: win.id,
      winId: win.id,
      actorUserId: user.sub,
      actorRole: user.role,
    };
    // The record names the campaign and the win, so it waits for whoever has them locked.
    await spinWrite(this.prisma, scope.clientId, (tx) => tx.spinChange.create({ data }));
    // Signed only now: the two minutes start when the link is sent.
    const claims: PanPhotoClaims = { typ: TOKEN_TYPE, win: win.id, clientId: scope.clientId, by: user.sub };
    const token = this.jwt.sign(claims, { secret: this.config.get<string>('JWT_SECRET'), algorithm: 'HS256', expiresIn: PAN_PHOTO_LINK_SECONDS });
    const expiresAt = new Date(Date.now() + PAN_PHOTO_LINK_SECONDS * 1000);
    return { url: `/api/spin/results/pan-photo?token=${encodeURIComponent(token)}`, expiresAt };
  }

  async open(user: JwtPayload, token: string): Promise<StoredObjectStream & { type: string; disposition: string }> {
    const refused = () => new NotFoundException('This link has expired. Open the PAN photo again from the winner.');
    let claims: Partial<PanPhotoClaims>;
    try {
      claims = this.jwt.verify<PanPhotoClaims>(token, { secret: this.config.get<string>('JWT_SECRET'), algorithms: ['HS256'] });
    } catch {
      throw refused();
    }
    if (claims.typ !== TOKEN_TYPE || !claims.win || claims.clientId !== user.clientId || claims.by !== user.sub) throw refused();
    const { win } = await this.find(user, claims.win);
    const file = await this.storage.openBoundedObject(win.panImageKey);
    if (!file) throw new NotFoundException('The PAN photo could not be read.');
    const viewable = VIEWABLE.has(file.contentType);
    return { ...file, type: viewable ? file.contentType : 'application/octet-stream', disposition: viewable ? 'inline' : 'attachment; filename="pan-photo"' };
  }
}
