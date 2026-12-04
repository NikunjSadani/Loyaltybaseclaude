/**
 * Scratch cards — outlet list (WP-W2; SCRATCH-CARD-MODULE-DESIGN.md §2.3 ScratchOutlet/ScratchOutletUpload, §4.1, §5.1).
 * TENANT-SCOPED: every query filters by the caller's clientId (the JWT tenant — an assumed Gifsy admin is pinned to the
 * assumed tenant); the module answers 404 unless the tenant's `features.scratchCards` flag is on (ScratchFeatureGuard on
 * the controllers).
 *
 * Setup (GIFSY_ADMIN assumed into the client — D8/OQ-4): template → upload PREVIEW (every row classified: new / update /
 * unchanged / conflict / rejected-with-reason; KYC auto-link matches; warnings) → CONFIRM by previewId + the SAME file
 * (SHA-256 checked) in ONE transaction under a campaign-level advisory lock, re-analysed inside it. A newer preview of
 * the same campaign discards the older one (stale-tab guard — VoucherDispersal previewId pattern); confirming an
 * already-confirmed preview returns the stored result (idempotent).
 *
 * Lookup (SALES, used by the redeem form — §4.1): by outlet ID ignoring case (D5), within the caller's tenant +
 * campaign only; mobiles are masked (M4).
 *
 * Owner rule "no silent pass-through": every rejected / conflict row is in the preview, the confirm result and the
 * stored upload row (`rejectedRows`) with its reason. PII never logged.
 */
import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { REPORTS_CLIENT_ID } from '../../common/report-recipients';
import { SCRATCH_ASSUME_FIRST_MESSAGE } from '../scratch-feature.guard';
import {
  buildScratchOutletTemplate,
  checkOutletIdFormat,
  compileOutletIdFormat,
  maskMobile,
  OUTLET_ID_MAX_CHARS,
  outletCodeKeyOf,
  parseScratchOutletFile,
  type OutletIdFormat,
  type ParsedScratchOutletRow,
  type RejectedScratchOutletRow,
} from './scratch-outlets.parse';
import {
  classifyScratchOutletRows,
  type ClassifiedScratchOutletRow,
  type ClassifiedScratchOutletUpload,
  type ExistingScratchOutlet,
  type PortalOutletMatch,
} from './scratch-outlets.classify';

export const SCRATCH_SALES_ROLES = ['SALES_HO', 'SALES_STATE_HEAD', 'SALES_ASM', 'SALES_SO', 'SALES_ISR'] as const;

/** Rows of the new / update / unchanged lists sent back in a preview (rejected / conflict / warning rows: ALL). */
const PREVIEW_ROW_CAP = 500;
const CHUNK = 1000;

type Db = Prisma.TransactionClient | PrismaService;

const EXISTING_SELECT = {
  id: true,
  outletCode: true,
  outletCodeKey: true,
  name: true,
  nameSource: true,
  inList: true,
  uploadMobile: true,
  uploadZone: true,
  uploadExtra: true,
  matchedOutletId: true,
  matchedPartnerId: true,
  boundMobile: true,
  upiId: true,
  clubId: true,
} as const;

/** A stored "not applied" row (rejectedRows JSON): parse rejects + conflicts, each with its reasons. */
export interface StoredRejectedRow {
  rowNumber: number;
  outletCode: string;
  kind: 'REJECTED' | 'CONFLICT';
  reasons: string[];
}

function chunks<T>(xs: T[], n = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

interface CampaignRow {
  id: string;
  clientId: string;
  code: string;
  name: string;
  outletIdPattern: string | null;
  outletIdMinLen: number | null;
  outletIdMaxLen: number | null;
  /** Read only for settings.outletIdSamples (the format hint's examples, F-c). */
  settings?: unknown;
}

@Injectable()
export class ScratchOutletsService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Access ──────────────────────────────────────────────────────────────────────────────────

  // The tenant flag (`features.scratchCards`, 404 + SCRATCH_MODULE_OFF_MESSAGE when off; un-assumed Gifsy ⇒ 400) is the
  // shared ScratchFeatureGuard on both controllers — read uncached, so switching the module off is immediate. The
  // checks below are the role / assumed-tenant defence in depth (the service is also callable from other modules).

  /** Setup: a GIFSY_ADMIN assumed into the client (D8, OQ-4). Returns that clientId. */
  private setupClient(user: JwtPayload): string {
    if (user.role !== 'GIFSY_ADMIN') throw new ForbiddenException('Only a Gifsy admin can manage scratch-card outlet lists.');
    if (!user.assumed || !user.clientId || user.clientId === REPORTS_CLIENT_ID) {
      throw new BadRequestException(SCRATCH_ASSUME_FIRST_MESSAGE);
    }
    return user.clientId;
  }

  /** Redeem-form lookup: SALES roles of the tenant (§5.2). */
  private salesClient(user: JwtPayload): string {
    if (!(SCRATCH_SALES_ROLES as readonly string[]).includes(user.role)) throw new ForbiddenException('Forbidden');
    if (!user.clientId) throw new ForbiddenException('Forbidden');
    return user.clientId;
  }

  private async campaign(db: Db, clientId: string, campaignId: string): Promise<CampaignRow> {
    const c = await db.scratchCampaign.findFirst({
      where: { id: campaignId, clientId },
      select: { id: true, clientId: true, code: true, name: true, outletIdPattern: true, outletIdMinLen: true, outletIdMaxLen: true, settings: true },
    });
    if (!c) throw new NotFoundException('Campaign not found');
    return c;
  }

  private format(c: CampaignRow): OutletIdFormat {
    try {
      return compileOutletIdFormat(c);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  // ── Template ────────────────────────────────────────────────────────────────────────────────

  async template(user: JwtPayload, campaignId: string): Promise<{ buffer: Buffer; filename: string }> {
    const clientId = await this.setupClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    return { buffer: buildScratchOutletTemplate(c), filename: `scratch-outlets-${c.code}-template.xlsx` };
  }

  // ── Analysis (preview + confirm; confirm re-runs it inside its transaction) ─────────────────

  private async analyse(db: Db, clientId: string, campaignId: string, rows: ParsedScratchOutletRow[]): Promise<ClassifiedScratchOutletUpload> {
    const keys = [...new Set(rows.map((r) => r.outletCodeKey))];
    const mobiles = [...new Set(rows.map((r) => r.mobile).filter((m): m is string => !!m))];

    const existingByKey = new Map<string, ExistingScratchOutlet>();
    for (const part of chunks(keys)) {
      const found = await db.scratchOutlet.findMany({ where: { clientId, campaignId, outletCodeKey: { in: part } }, select: EXISTING_SELECT });
      for (const o of found) existingByKey.set(o.outletCodeKey, o as ExistingScratchOutlet);
    }

    // KYC auto-link: portal Outlets of THIS tenant, code matched ignoring case (D5).
    const portalByKey = new Map<string, PortalOutletMatch[]>();
    for (const part of chunks(keys)) {
      const found = await db.outlet.findMany({
        where: { clientId, outletCode: { in: part, mode: 'insensitive' } },
        select: { id: true, outletCode: true, partnerId: true },
      });
      for (const o of found) {
        const k = outletCodeKeyOf(o.outletCode);
        portalByKey.set(k, [...(portalByKey.get(k) ?? []), o]);
      }
    }

    const mobileHolders: ExistingScratchOutlet[] = [];
    for (const part of chunks(mobiles)) {
      const found = await db.scratchOutlet.findMany({
        where: { clientId, campaignId, OR: [{ uploadMobile: { in: part } }, { boundMobile: { in: part } }] },
        select: EXISTING_SELECT,
      });
      mobileHolders.push(...(found as ExistingScratchOutlet[]));
    }
    return classifyScratchOutletRows({ rows, existingByKey, portalByKey, mobileHolders });
  }

  private parse(file: Express.Multer.File | undefined, fmt: OutletIdFormat) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose the outlet list (.xlsx) to upload.');
    const parsed = parseScratchOutletFile(file.buffer, fmt);
    if (parsed.fileError) throw new BadRequestException(parsed.fileError);
    return parsed;
  }

  /** A classifier-REJECTED row (shared list mobile) in the same shape as a parse reject. */
  private static asRejected(r: ClassifiedScratchOutletRow): RejectedScratchOutletRow {
    return { rowNumber: r.rowNumber, outletCode: r.outletCode, name: r.name ?? '', reasons: r.reasons };
  }

  /** Parse rejects + classifier rejects (shared list mobile), in row order. */
  private static allRejected(parsed: RejectedScratchOutletRow[], cls: ClassifiedScratchOutletRow[]): RejectedScratchOutletRow[] {
    return [...parsed, ...cls.map(ScratchOutletsService.asRejected)].sort((a, b) => a.rowNumber - b.rowNumber);
  }

  private static stored(rejected: RejectedScratchOutletRow[], conflicts: ClassifiedScratchOutletRow[]): StoredRejectedRow[] {
    return [
      ...rejected.map((r) => ({ rowNumber: r.rowNumber, outletCode: r.outletCode, kind: 'REJECTED' as const, reasons: r.reasons })),
      ...conflicts.map((r) => ({ rowNumber: r.rowNumber, outletCode: r.outletCode, kind: 'CONFLICT' as const, reasons: r.reasons })),
    ].sort((a, b) => a.rowNumber - b.rowNumber);
  }

  private static view(r: ClassifiedScratchOutletRow) {
    return {
      rowNumber: r.rowNumber,
      outletCode: r.outletCode,
      kind: r.kind,
      name: r.name,
      mobileMasked: r.mobileMasked,
      mobile: r.mobile,
      zone: r.zone,
      changes: r.changes,
      kept: r.kept,
      warnings: r.warnings,
      reasons: r.reasons,
      kycLinkedTo: r.kycLink?.portalOutletCode ?? null,
    };
  }

  // ── Preview ─────────────────────────────────────────────────────────────────────────────────

  async preview(user: JwtPayload, campaignId: string, file: Express.Multer.File | undefined) {
    const clientId = await this.setupClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const fmt = this.format(c);
    const parsed = this.parse(file, fmt);
    const cls = await this.analyse(this.prisma, clientId, campaignId, parsed.rows);
    // Every row not applied: parse rejects + shared-list-mobile rejects (owner 2026-11-30) + conflicts.
    const rejected = ScratchOutletsService.allRejected(parsed.rejected, cls.rejectedRows);
    const rejectedRows = ScratchOutletsService.stored(rejected, cls.conflictRows);

    const previewId = `pv${randomBytes(12).toString('hex')}`;
    // Stale-tab guard: a newer preview replaces any open one of this campaign.
    await this.prisma.scratchOutletUpload.updateMany({
      where: { clientId, campaignId, status: 'PREVIEWED' },
      data: { status: 'DISCARDED', previewId: null },
    });
    const up = await this.prisma.scratchOutletUpload.create({
      data: {
        clientId,
        campaignId,
        fileName: (file!.originalname || 'outlets.xlsx').slice(0, 200),
        fileSha256: parsed.sha256,
        previewId,
        status: 'PREVIEWED',
        rowsInFile: parsed.rowsInFile,
        createdCount: cls.newRows.length,
        updatedCount: cls.updateRows.length,
        rejectedCount: rejectedRows.length,
        rejectedRows: rejectedRows as unknown as Prisma.InputJsonValue,
        uploadedById: user.sub,
      },
    });

    const all = [...cls.newRows, ...cls.updateRows, ...cls.unchangedRows];
    const cap = (xs: ClassifiedScratchOutletRow[]) => ({ rows: xs.slice(0, PREVIEW_ROW_CAP).map(ScratchOutletsService.view), total: xs.length, truncated: xs.length > PREVIEW_ROW_CAP });
    return {
      previewId,
      uploadId: up.id,
      fileName: up.fileName,
      fileSha256: parsed.sha256,
      campaign: { id: c.id, code: c.code, name: c.name },
      formatHint: fmt.hint,
      rowsInFile: parsed.rowsInFile,
      blankRows: parsed.blankRows,
      counts: {
        new: cls.newRows.length,
        update: cls.updateRows.length,
        unchanged: cls.unchangedRows.length,
        rejected: rejected.length,
        conflict: cls.conflictRows.length,
        warnings: all.filter((r) => r.warnings.length).length,
        kept: all.filter((r) => r.kept.length).length,
        kycLinked: [...cls.newRows, ...cls.updateRows].filter((r) => r.data.matchedOutletId).length,
      },
      rejected,
      conflicts: cls.conflictRows.map(ScratchOutletsService.view),
      warnings: all.filter((r) => r.warnings.length || r.kept.length).map(ScratchOutletsService.view),
      newRows: cap(cls.newRows),
      updateRows: cap(cls.updateRows),
      unchangedRows: cap(cls.unchangedRows),
    };
  }

  // ── Confirm ─────────────────────────────────────────────────────────────────────────────────

  async confirm(user: JwtPayload, campaignId: string, previewId: string, file: Express.Multer.File | undefined) {
    const clientId = await this.setupClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const fmt = this.format(c);
    const parsed = this.parse(file, fmt);

    return this.prisma.$transaction(
      async (tx) => {
        // Serialise uploads of this campaign (a redemption creating an outlet on the spot is handled below).
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'scratch:outlets-upload:' + campaignId}, 0))`;
        const up = await tx.scratchOutletUpload.findFirst({ where: { clientId, campaignId, previewId } });
        if (!up) {
          throw new ConflictException('This preview is no longer current — a newer file was previewed for this campaign, or it was discarded. Preview the file again.');
        }
        if (up.status === 'CONFIRMED') {
          return {
            repeat: true,
            uploadId: up.id,
            created: up.createdCount,
            updated: up.updatedCount,
            unchanged: null as number | null,
            notApplied: up.rejectedCount,
            rejected: ((up.rejectedRows as unknown as StoredRejectedRow[]) ?? []).filter((r) => r.kind !== 'CONFLICT'),
            conflicts: ((up.rejectedRows as unknown as StoredRejectedRow[]) ?? []).filter((r) => r.kind === 'CONFLICT'),
            warnings: [] as ReturnType<typeof ScratchOutletsService.view>[],
          };
        }
        if (up.status !== 'PREVIEWED') throw new ConflictException('This preview was discarded. Preview the file again.');
        if (up.fileSha256 !== parsed.sha256) {
          throw new BadRequestException('This is not the file that was previewed (or it changed since). Preview it again before confirming.');
        }

        const cls = await this.analyse(tx, clientId, campaignId, parsed.rows);
        const conflicts = [...cls.conflictRows];
        const rejectedCls = [...cls.rejectedRows];
        const applied: ClassifiedScratchOutletRow[] = [];
        let created = 0;
        let updated = 0;

        // NEW rows. A rep may have created one of these outlets on the spot since we read (D6): those are re-classified
        // against the fresh row and go through the update path (never skipped silently).
        let toUpdate = [...cls.updateRows];
        for (const part of chunks(cls.newRows)) {
          const res = await tx.scratchOutlet.createMany({
            data: part.map((r) => ({
              clientId,
              campaignId,
              outletCode: r.outletCode,
              outletCodeKey: r.outletCodeKey,
              ...r.data,
              uploadExtra: (r.data.uploadExtra ?? Prisma.DbNull) as Prisma.InputJsonValue,
              inList: true,
              lastUploadId: up.id,
              createdByUserId: user.sub,
            })),
            skipDuplicates: true,
          });
          if (res.count === part.length) {
            created += part.length;
            applied.push(...part);
            continue;
          }
          const mine = await tx.scratchOutlet.findMany({
            where: { clientId, campaignId, outletCodeKey: { in: part.map((r) => r.outletCodeKey) }, lastUploadId: up.id },
            select: { outletCodeKey: true },
          });
          const mineKeys = new Set(mine.map((m) => m.outletCodeKey));
          created += mineKeys.size;
          applied.push(...part.filter((r) => mineKeys.has(r.outletCodeKey)));
          const raced = new Set(part.filter((r) => !mineKeys.has(r.outletCodeKey)).map((r) => r.outletCodeKey));
          const again = await this.analyse(tx, clientId, campaignId, parsed.rows.filter((r) => raced.has(r.outletCodeKey)));
          conflicts.push(...again.conflictRows);
          rejectedCls.push(...again.rejectedRows);
          toUpdate = toUpdate.concat(again.updateRows);
          applied.push(...again.unchangedRows);
        }

        // UPDATE rows — conditional on the bound mobile we classified against (a redemption binding a mobile meanwhile
        // must not end up with a different list mobile — M4). On a miss: re-classify that row once.
        for (const r of toUpdate) {
          const ok = await this.applyUpdate(tx, clientId, campaignId, up.id, r);
          if (ok) {
            updated++;
            applied.push(r);
            continue;
          }
          const row = parsed.rows.find((p) => p.outletCodeKey === r.outletCodeKey)!;
          const again = await this.analyse(tx, clientId, campaignId, [row]);
          const fresh = again.updateRows[0];
          if (again.rejectedRows.length) rejectedCls.push(...again.rejectedRows);
          else if (again.conflictRows.length) conflicts.push(...again.conflictRows);
          else if (fresh && (await this.applyUpdate(tx, clientId, campaignId, up.id, fresh))) {
            updated++;
            applied.push(fresh);
          } else if (again.unchangedRows.length) applied.push(...again.unchangedRows);
          else {
            conflicts.push({
              ...r,
              kind: 'CONFLICT',
              reasons: ['This outlet changed while the upload was being saved (it was just redeemed). Not applied — upload the file again.'],
            });
          }
        }

        const rejected = ScratchOutletsService.allRejected(parsed.rejected, rejectedCls);
        const rejectedRows = ScratchOutletsService.stored(rejected, conflicts);
        const claimed = await tx.scratchOutletUpload.updateMany({
          where: { id: up.id, clientId, status: 'PREVIEWED', previewId },
          data: { status: 'CONFIRMED' },
        });
        if (claimed.count !== 1) throw new ConflictException('This preview is no longer current. Preview the file again.');
        await tx.scratchOutletUpload.update({
          where: { id: up.id },
          data: {
            confirmedAt: new Date(),
            createdCount: created,
            updatedCount: updated,
            rejectedCount: rejectedRows.length,
            rejectedRows: rejectedRows as unknown as Prisma.InputJsonValue,
          },
        });
        const unchanged = cls.unchangedRows.length;
        await tx.auditLog.create({
          data: {
            actorId: user.sub,
            action: 'IMPORT',
            entityType: 'ScratchOutletUpload',
            entityId: up.id,
            newValues: { campaignId, created, updated, unchanged, rejected: rejected.length, conflicts: conflicts.length, rowsInFile: parsed.rowsInFile },
            metadata: { clientId, fileSha256: parsed.sha256 },
          },
        });
        const withNotes = applied.filter((r) => r.warnings.length || r.kept.length).map(ScratchOutletsService.view);
        return {
          repeat: false,
          uploadId: up.id,
          created,
          updated,
          unchanged: unchanged as number | null,
          notApplied: rejectedRows.length,
          rejected: rejectedRows.filter((r) => r.kind === 'REJECTED'),
          conflicts: conflicts.map(ScratchOutletsService.view),
          warnings: withNotes,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 180_000, maxWait: 10_000 },
    );
  }

  private async applyUpdate(tx: Prisma.TransactionClient, clientId: string, campaignId: string, uploadId: string, r: ClassifiedScratchOutletRow): Promise<boolean> {
    const data: Prisma.ScratchOutletUpdateManyMutationInput = { ...r.data, lastUploadId: uploadId } as Prisma.ScratchOutletUpdateManyMutationInput;
    if ('uploadExtra' in r.data) data.uploadExtra = (r.data.uploadExtra ?? Prisma.DbNull) as Prisma.InputJsonValue;
    const res = await tx.scratchOutlet.updateMany({
      where: { id: r.existingId!, clientId, campaignId, boundMobile: r.expectBoundMobile },
      data,
    });
    return res.count === 1;
  }

  // ── Setup reads ─────────────────────────────────────────────────────────────────────────────

  async list(user: JwtPayload, campaignId: string, q: { q?: string; list?: 'ALL' | 'IN_LIST' | 'NOT_IN_LIST'; page?: number; pageSize?: number }) {
    const clientId = await this.setupClient(user);
    await this.campaign(this.prisma, clientId, campaignId);
    const where: Prisma.ScratchOutletWhereInput = { clientId, campaignId };
    if (q.list === 'IN_LIST') where.inList = true;
    if (q.list === 'NOT_IN_LIST') where.inList = false;
    const s = q.q?.trim();
    if (s) where.OR = [{ outletCodeKey: { contains: s.toUpperCase() } }, { name: { contains: s, mode: 'insensitive' } }, { uploadMobile: { contains: s } }];
    const pageSize = Math.min(Math.max(q.pageSize ?? 50, 1), 200);
    const page = Math.max(q.page ?? 1, 1);
    const [total, rows] = await Promise.all([
      this.prisma.scratchOutlet.count({ where }),
      this.prisma.scratchOutlet.findMany({
        where,
        orderBy: { outletCodeKey: 'asc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          outletCode: true,
          name: true,
          nameSource: true,
          inList: true,
          uploadMobile: true,
          uploadZone: true,
          matchedOutletId: true,
          boundMobile: true,
          upiId: true,
          clubId: true,
          cardsIssued: true,
          cumulativeCases: true,
          updatedAt: true,
        },
      }),
    ]);
    return {
      total,
      page,
      pageSize,
      rows: rows.map((r) => ({
        id: r.id,
        outletCode: r.outletCode,
        name: r.name,
        nameLocked: r.nameSource === 'UPLOAD',
        inList: r.inList,
        // A Gifsy admin (the uploader) sees the list mobile in full; the bound mobile masked.
        listMobile: r.uploadMobile,
        boundMobileMasked: maskMobile(r.boundMobile),
        zone: r.uploadZone,
        kycLinked: !!r.matchedOutletId,
        hasUpi: !!r.upiId,
        redeemed: !!(r.boundMobile || r.clubId),
        cardsIssued: r.cardsIssued,
        cumulativeCases: r.cumulativeCases.toString(),
        updatedAt: r.updatedAt,
      })),
    };
  }

  async uploads(user: JwtPayload, campaignId: string) {
    const clientId = await this.setupClient(user);
    await this.campaign(this.prisma, clientId, campaignId);
    const ups = await this.prisma.scratchOutletUpload.findMany({
      where: { clientId, campaignId, status: 'CONFIRMED' },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, fileName: true, rowsInFile: true, createdCount: true, updatedCount: true, rejectedCount: true, rejectedRows: true, confirmedAt: true, uploadedById: true },
    });
    return ups.map((u) => ({ ...u, rejectedRows: (u.rejectedRows as unknown as StoredRejectedRow[]) ?? [] }));
  }

  // ── Lookup (redeem form, SALES) ─────────────────────────────────────────────────────────────

  async lookup(user: JwtPayload, campaignId: string, rawCode: string | undefined) {
    const clientId = await this.salesClient(user);
    const c = await this.campaign(this.prisma, clientId, campaignId);
    const code = (rawCode ?? '').trim();
    if (!code) throw new BadRequestException('Enter the outlet ID.');
    if (code.length > OUTLET_ID_MAX_CHARS) throw new BadRequestException(`Outlet ID is longer than ${OUTLET_ID_MAX_CHARS} characters.`);
    const key = outletCodeKeyOf(code);
    const o = await this.prisma.scratchOutlet.findFirst({
      where: { clientId, campaignId, outletCodeKey: key },
      select: {
        outletCode: true,
        name: true,
        nameSource: true,
        inList: true,
        uploadMobile: true,
        boundMobile: true,
        cumulativeCases: true,
        cardsIssued: true,
        club: { select: { id: true, name: true, capPerOutlet: true } },
      },
    });
    let reason: string | null;
    let hint: string | null = null;
    try {
      const fmt = compileOutletIdFormat(c);
      hint = fmt.hint;
      reason = checkOutletIdFormat(code, fmt);
    } catch (e) {
      reason = (e as Error).message;
    }
    return {
      outletCode: o?.outletCode ?? code,
      exists: !!o,
      inList: o?.inList ?? false,
      name: o?.name ?? null,
      nameLocked: o?.nameSource === 'UPLOAD',
      hasListMobile: !!o?.uploadMobile,
      // In FULL — owner decision 2026-11-30 (plan §2, walkthrough #2 F-e): staff see the outlet mobile unmasked.
      listMobile: o?.uploadMobile ?? null,
      boundMobile: o?.boundMobile ?? null,
      club: o?.club ? { id: o.club.id, name: o.club.name } : null,
      capPerOutlet: o?.club?.capPerOutlet ?? null,
      cumulativeCases: o ? o.cumulativeCases.toString() : '0',
      cardsIssued: o?.cardsIssued ?? 0,
      format: { ok: reason === null, reason, hint },
    };
  }
}
