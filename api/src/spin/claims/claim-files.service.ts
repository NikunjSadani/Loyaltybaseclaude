import { HttpException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService, type StoredObjectStream } from '../../storage/storage.service';
import { lockSpinRows, SpinBusyError } from '../core';
import { scrub, SPIN_PII_RETENTION_MS } from '../play/play-rules';
import { SpinPanService, type SpinPanPhoto, type SpinPrivateFileKind, type UsablePan } from '../play/spin-pan.service';
import { gifsyClientOf, spinChangeRow, spinWrite } from '../setup/spin-write';
import { filesOfWin, WIN_FILES_SELECT, type StoredClaimFile } from './claim-files';

export const CLAIM_FILE_LINK_SECONDS = 120;
const TOKEN_TYPE = 'spin-claim-file';
/** Shown in the page. Anything else is sent as a plain download, so it can never run in the browser. */
const VIEWABLE = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);

/** No `sub` claim, so it can never be read as a login token. No storage key either. */
interface FileClaims { typ: string; win: string; file: string; clientId: string; by: string }

export interface NewClaimFile {
  kind: SpinPrivateFileKind;
  /** From SpinPanService.checkPhoto, or usablePan: then the KYC file is copied. */
  photo: SpinPanPhoto | UsablePan;
}

/** Private files of a claim: PAN photo, other images, delivery proofs. Gifsy only. Links work like SpinPanPhotoService's. */
@Injectable()
export class SpinClaimFilesService {
  private readonly logger = new Logger(SpinClaimFilesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pan: SpinPanService,
    private readonly storage: StorageService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  /** Records the view, THEN returns a two-minute link for this login and client. */
  async createLink(user: JwtPayload, campaignId: string, winId: string, fileId: string): Promise<{ url: string; expiresAt: Date }> {
    const clientId = gifsyClientOf(user);
    const file = await this.find(clientId, winId, fileId, campaignId);
    const row = spinChangeRow(user, campaignId, { action: 'PAN_PHOTO_VIEW', entityType: 'WIN', entityId: winId, after: { kind: file.kind, label: file.label } });
    await spinWrite(this.prisma, clientId, (tx) => tx.spinChange.create({ data: { ...row, winId } }));
    // Signed only now: the two minutes start when the link is sent.
    const claims: FileClaims = { typ: TOKEN_TYPE, win: winId, file: fileId, clientId, by: user.sub };
    const token = this.jwt.sign(claims, { secret: this.config.get<string>('JWT_SECRET'), algorithm: 'HS256', expiresIn: CLAIM_FILE_LINK_SECONDS });
    return { url: `/api/spin/claims/file?token=${encodeURIComponent(token)}`, expiresAt: new Date(Date.now() + CLAIM_FILE_LINK_SECONDS * 1000) };
  }

  async open(user: JwtPayload, token: string): Promise<StoredObjectStream & { type: string; disposition: string }> {
    const clientId = gifsyClientOf(user);
    const refused = () => new NotFoundException('This link has expired. Open the file again from the claim.');
    let claims: Partial<FileClaims>;
    try {
      claims = this.jwt.verify<FileClaims>(token, { secret: this.config.get<string>('JWT_SECRET'), algorithms: ['HS256'] });
    } catch {
      throw refused();
    }
    if (claims.typ !== TOKEN_TYPE || !claims.win || !claims.file || claims.clientId !== clientId || claims.by !== user.sub) throw refused();
    const { key } = await this.find(clientId, claims.win, claims.file);
    const file = await this.storage.openBoundedObject(key);
    if (!file) throw new NotFoundException('The file could not be read.');
    const viewable = VIEWABLE.has(file.contentType);
    const ext = /\.([a-z0-9]{2,5})$/.exec(key)?.[1];
    return { ...file, type: viewable ? file.contentType : 'application/octet-stream', disposition: viewable ? 'inline' : `attachment; filename="claim-file${ext ? `.${ext}` : ''}"` };
  }

  private async find(clientId: string, winId: string, fileId: string, campaignId?: string): Promise<StoredClaimFile> {
    const win = await this.prisma.spinWin.findFirst({ where: { id: winId, clientId, campaignId }, select: WIN_FILES_SELECT });
    if (!win) throw new NotFoundException('Claim not found.');
    const file = filesOfWin(win).find((f) => f.fileId === fileId);
    if (!file) throw new NotFoundException('This file is no longer on the claim. Reload the page.');
    return file;
  }

  /**
   * Stores new files, then runs `save` with their keys in the same order. A refused save removes them. If nobody knows whether
   * it was saved they are kept, and those the claim does not use go into the history with a clean-up date.
   * ⚠️ `save` = the locked transaction and nothing after it: a later error would remove files that are in use.
   */
  async withFiles<T>(user: JwtPayload, where: { campaignId: string; winId: string }, files: NewClaimFile[], save: (keys: string[]) => Promise<T>): Promise<T> {
    const at = { clientId: gifsyClientOf(user), ...where };
    const keys: string[] = [];
    try {
      for (const f of files) keys.push(await this.pan.store(at, f.photo, f.kind));
    } catch (e) {
      for (const k of keys) await this.pan.discard(k);
      throw e;
    }
    try {
      return await save(keys);
    } catch (e) {
      const maybeSaved = !(e instanceof HttpException) || e instanceof InternalServerErrorException || (e instanceof SpinBusyError && e.maybeSaved);
      if (keys.length && maybeSaved) await this.recordKept(user, at, keys);
      else for (const k of keys) await this.pan.discard(k);
      throw e;
    }
  }

  /** The lock waits until the unclear transaction is over; then the claim uses the files or it does not. Never throws. */
  private async recordKept(user: JwtPayload, at: { clientId: string; campaignId: string; winId: string }, keys: string[]): Promise<void> {
    const { clientId, campaignId, winId } = at;
    this.logger.error(`A change of win ${winId} may or may not be saved; its files were kept: ${keys.join(', ')}`);
    try {
      await spinWrite(this.prisma, clientId, async (tx) => {
        const { now } = await lockSpinRows(tx, { clientId, campaignId, mode: 'SHARE', winId });
        const known = new Set(filesOfWin(await tx.spinWin.findUniqueOrThrow({ where: { id: winId }, select: WIN_FILES_SELECT })).map((f) => f.key));
        const unused = keys.filter((k) => !known.has(k));
        if (!unused.length) return;
        const row = spinChangeRow(user, campaignId, { action: 'CLAIM_FILE_KEPT', entityType: 'WIN', entityId: winId, reason: 'A change was not saved. Its files are not used and wait for clean-up.' });
        await tx.spinChange.create({ data: { ...row, winId, replacedFileKeys: unused, filesDeleteAfter: new Date(now.getTime() + SPIN_PII_RETENTION_MS), createdAt: now } });
      });
    } catch (e) {
      this.logger.error(`Kept files could not be recorded for clean-up: ${keys.join(', ')}: ${scrub(e)}`);
    }
  }
}
