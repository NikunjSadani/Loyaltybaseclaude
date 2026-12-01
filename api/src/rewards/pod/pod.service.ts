import type { Readable } from 'node:stream';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma, RedemptionStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { JwtPayload } from '../../common/decorators/current-user.decorator';
import { sniffFileType } from '../../common/file-signature';
import { tenantScope } from '../../common/tenant-scope';
import { GifsyRoleService } from '../../common/rbac/gifsy-role.service';
import { shouldWithholdVendorPii } from '../../vendor/vendor-pii.helper';
import {
  POD_ALLOWED_MIME,
  POD_KEY_PREFIX,
  POD_MAX_BYTES,
  POD_MAX_FILES,
  POD_PHYSICAL_ONLY_MESSAGE,
  POD_UPLOAD_STATUSES,
  isNoPod,
  isPhysicalGift,
  podViewerKind,
  isPodKeyForClient,
  podDisplayName,
  podServeAs,
  podUploadStatusMessage,
  verifyPodViewToken,
} from './pod.helpers';

/** Who is asking, resolved once per request. */
type PodViewer =
  | { kind: 'operator' } // GIFSY_ADMIN, or GIFSY_STAFF holding rewards:manage_orders
  | { kind: 'clientAdmin' }; // CLIENT_ADMIN — view only, own tenant

/** The client-facing shape of one POD file — never the object key. */
export interface PodFileDto {
  id: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  createdAt: Date;
  /** Who added it, in neutral words (a vendor's name is never shown to the client). */
  uploadedBy: 'Gifsy' | 'Fulfilment partner';
}

export interface PodListDto {
  orderId: string;
  orderNumber: string;
  status: string;
  files: PodFileDto[];
  maxFiles: number;
  /** The legacy typed POD link saved before uploads existed (shown read-only), else null. */
  legacyPodUrl: string | null;
  /** May THIS caller add files to this order right now (role + status + cap)? */
  canUpload: boolean;
  /** Why uploading is not possible right now (status / cap / privacy window), else null — never silent. */
  uploadBlockedReason: string | null;
  canRemove: boolean;
  /** A Delivered physical gift with no POD at all (flag only — never blocks delivery). */
  noPod: boolean;
  /** Vendor view only: the privacy window has passed, so files are no longer shown. */
  piiWithheld?: boolean;
}

export interface PodStream {
  stream: Readable;
  size: number;
  type: string;
  inline: boolean;
  fileName: string;
}

const ORDER_SELECT = {
  id: true,
  orderNumber: true,
  status: true,
  redemptionMode: true,
  fulfilmentChannel: true,
  podUrl: true,
  partner: { select: { clientId: true } },
} satisfies Prisma.RedemptionOrderSelect;

type PodOrder = Prisma.RedemptionOrderGetPayload<{ select: typeof ORDER_SELECT }>;

/** Files accepted in ONE upload request (memory bound — multer buffers the whole body). */
export const POD_FILES_PER_REQUEST = 1;

const POD_ROW_SELECT = {
  id: true,
  orderId: true,
  clientId: true,
  objectKey: true,
  fileName: true,
  contentType: true,
  sizeBytes: true,
  createdAt: true,
  removedAt: true,
  uploadedByVendorId: true,
} satisfies Prisma.RedemptionOrderPodSelect;

type PodRow = Prisma.RedemptionOrderPodGetPayload<{ select: typeof POD_ROW_SELECT }>;

/** Audit entity type for every POD upload / removal. */
export const POD_AUDIT_ENTITY = 'REDEMPTION_ORDER_POD';

/** A validated, sniffed upload waiting to be stored. */
interface ReadyFile {
  buffer: Buffer;
  size: number;
  mime: string;
  ext: string;
  fileName: string;
}

/**
 * Proof-of-delivery files on redemption orders (owner-approved 2026-11-30, PLATFORM-WIDE).
 *
 * ACCESS (security-critical — the files carry the recipient's PII):
 *  - Gifsy operator = GIFSY_ADMIN, or GIFSY_STAFF whose GifsyRole grants rewards:manage_orders (the same people who
 *    see the delivery address). Read scope follows `tenantScope`: an un-assumed GIFSY_ADMIN is platform-wide; an
 *    assumed operator (and any staff) is pinned to the JWT tenant. Upload + list + view + remove.
 *  - CLIENT_ADMIN: list + view ONLY, pinned to the JWT tenant.
 *  - VENDOR: list + view + upload ONLY on orders it fulfils (fulfilledByVendorId) in its pinned tenant, while it is
 *    ACTIVE with an ACTIVE grant, the order is past PENDING, and the vendor PII window (vendor-pii.helper) is open.
 *  - Anyone else (read-only staff, MIS, sales, members) → 403. A file outside the caller's scope → 404 (no leak).
 *  - PUBLIC: GET /v1/pod/view?token= — a 15-day HS256 token for ONE file (see pod.helpers mintPodViewToken).
 *
 * The object key is server-built (`pod/<orderClientId>/<yyyy-mm>/<uuid>-pod.<ext>`, extension from the SNIFFED
 * type) and never accepted from, or returned to, a client.
 */
@Injectable()
export class PodService {
  private readonly logger = new Logger(PodService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    // @Global RbacModule — @Optional only so slim test modules construct; absent → staff denied (fail closed).
    @Optional() private readonly gifsyRoles?: GifsyRoleService,
  ) {}

  // ─── Who may do what ────────────────────────────────────────────────────────────────────────────────────────

  /** Resolve the portal caller (Gifsy operator / client admin), or 403. */
  private async viewer(user: JwtPayload): Promise<PodViewer> {
    // ONE rule (pod.helpers podViewerKind) — the Redemption report uses the same function for its POD links.
    const kind = await podViewerKind(user, this.gifsyRoles ? (id) => this.gifsyRoles!.getPermissions(id) : undefined);
    if (kind) return { kind };
    if (user?.role === 'GIFSY_STAFF') {
      throw new ForbiddenException('Proof of delivery is available to Gifsy staff who manage orders.');
    }
    if (user?.role === 'CLIENT_ADMIN') throw new ForbiddenException('No client context for this admin.');
    throw new ForbiddenException('You do not have access to proof of delivery.');
  }

  private async requireOperator(user: JwtPayload): Promise<void> {
    const v = await this.viewer(user);
    if (v.kind !== 'operator') throw new ForbiddenException('Only Gifsy can add or remove proof of delivery.');
  }

  /** The order, inside the portal caller's tenant scope, or 404. */
  private async findOrderForPortal(user: JwtPayload, viewer: PodViewer, orderId: string): Promise<PodOrder & { clientId: string }> {
    // Operator → tenantScope (un-assumed GIFSY_ADMIN = all tenants; assumed / staff = the JWT tenant).
    // Client admin → ALWAYS the JWT tenant (never platform-wide).
    const scope = viewer.kind === 'operator' ? tenantScope(user) : user.clientId;
    if (viewer.kind === 'clientAdmin' && !scope) throw new NotFoundException('Order not found');
    const order = await this.prisma.redemptionOrder.findFirst({
      where: { id: orderId, ...(scope ? { partner: { clientId: scope } } : {}) },
      select: ORDER_SELECT,
    });
    const clientId = order?.partner?.clientId;
    if (!order || !clientId) throw new NotFoundException('Order not found');
    return { ...order, clientId };
  }

  // ─── Vendor scope (mirrors VendorPortalService.resolveScope + its order WHERE) ───────────────────────────────

  private async vendorScope(user: JwtPayload): Promise<{ vendorId: string; clientId: string }> {
    if (user?.role !== 'VENDOR' || !user.vendorId || !user.clientId) {
      throw new ForbiddenException('Vendor portal is for vendor logins only');
    }
    const vendor = await this.prisma.vendor.findFirst({ where: { id: user.vendorId }, select: { id: true, status: true } });
    if (!vendor || vendor.status !== 'ACTIVE') throw new ForbiddenException('This vendor account is suspended');
    const grant = await this.prisma.vendorTenantGrant.findFirst({
      where: { vendorId: user.vendorId, clientId: user.clientId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (!grant) throw new ForbiddenException('This vendor is not authorised for this brand');
    return { vendorId: vendor.id, clientId: user.clientId };
  }

  /** The vendor's OWN order (assigned to it, its tenant, past PENDING) + whether the PII window has closed. */
  private async findOrderForVendor(user: JwtPayload, orderId: string) {
    const scope = await this.vendorScope(user);
    const order = await this.prisma.redemptionOrder.findFirst({
      where: {
        id: orderId,
        fulfilledByVendorId: scope.vendorId,
        partner: { clientId: scope.clientId },
        status: { not: RedemptionStatus.PENDING },
      },
      select: {
        ...ORDER_SELECT,
        deliveredAt: true,
        cancelledAt: true,
        updatedAt: true,
        // Terminal transitions only — the stable retention-clock source (same as the vendor order view).
        statusHistory: {
          where: { toStatus: { in: [RedemptionStatus.DELIVERED, RedemptionStatus.CANCELLED, RedemptionStatus.FAILED] } },
          select: { toStatus: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    const withheld = shouldWithholdVendorPii(order, new Date());
    return { order: { ...order, clientId: scope.clientId }, scope, withheld };
  }

  private static readonly VENDOR_WINDOW_CLOSED =
    'The privacy window for this order has passed, so its proof-of-delivery files are no longer available to you. Contact Gifsy if you need them.';

  // ─── Listing ────────────────────────────────────────────────────────────────────────────────────────────────

  private toDto(r: PodRow): PodFileDto {
    return {
      id: r.id,
      fileName: r.fileName,
      contentType: r.contentType,
      sizeBytes: r.sizeBytes,
      createdAt: r.createdAt,
      uploadedBy: r.uploadedByVendorId ? 'Fulfilment partner' : 'Gifsy',
    };
  }

  private async liveRows(orderId: string, clientId: string): Promise<PodRow[]> {
    return this.prisma.redemptionOrderPod.findMany({
      where: { orderId, clientId, removedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: POD_ROW_SELECT,
    });
  }

  private buildList(
    order: PodOrder,
    rows: PodRow[],
    opts: { mayUpload: boolean; canRemove: boolean; blockedWhenAllowed?: string | null },
  ): PodListDto {
    let uploadBlockedReason: string | null = null;
    if (opts.mayUpload) {
      if (!isPhysicalGift(order)) uploadBlockedReason = POD_PHYSICAL_ONLY_MESSAGE;
      else if (!POD_UPLOAD_STATUSES.includes(order.status)) uploadBlockedReason = podUploadStatusMessage(order.status);
      else if (rows.length >= POD_MAX_FILES) {
        uploadBlockedReason = `This order already has the maximum of ${POD_MAX_FILES} proof-of-delivery files.${
          opts.canRemove ? ' Remove one to add another.' : ' Contact Gifsy to remove a wrong file.'
        }`;
      } else if (opts.blockedWhenAllowed) uploadBlockedReason = opts.blockedWhenAllowed;
    }
    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      files: rows.map((r) => this.toDto(r)),
      maxFiles: POD_MAX_FILES,
      legacyPodUrl: (order.podUrl ?? '').trim() || null,
      canUpload: opts.mayUpload && uploadBlockedReason === null,
      uploadBlockedReason,
      canRemove: opts.canRemove,
      noPod: isNoPod({ ...order, livePodCount: rows.length }),
    };
  }

  /** GET /v1/rewards/orders/:id/pod — Gifsy operator / client admin. */
  async listForPortal(user: JwtPayload, orderId: string): Promise<PodListDto> {
    const viewer = await this.viewer(user);
    const order = await this.findOrderForPortal(user, viewer, orderId);
    const rows = await this.liveRows(order.id, order.clientId);
    const operator = viewer.kind === 'operator';
    return this.buildList(order, rows, { mayUpload: operator, canRemove: operator });
  }

  /** GET /v1/vendor/orders/:id/pod — the fulfilling vendor, inside the PII window. */
  async listForVendor(user: JwtPayload, orderId: string): Promise<PodListDto> {
    const { order, withheld } = await this.findOrderForVendor(user, orderId);
    if (withheld) {
      // Files are personal data about the recipient — once the window closes, the vendor sees none of them.
      return {
        ...this.buildList(order, [], { mayUpload: false, canRemove: false }),
        noPod: false,
        legacyPodUrl: null,
        canUpload: false,
        uploadBlockedReason: PodService.VENDOR_WINDOW_CLOSED,
        piiWithheld: true,
      };
    }
    const rows = await this.liveRows(order.id, order.clientId);
    return { ...this.buildList(order, rows, { mayUpload: true, canRemove: false }), piiWithheld: false };
  }

  // ─── Viewing (authenticated stream) ─────────────────────────────────────────────────────────────────────────

  private async openRow(row: PodRow, clientId: string): Promise<PodStream> {
    // Defence in depth: the row's tenant and its key folder must both be the order's tenant.
    if (row.clientId !== clientId || !isPodKeyForClient(row.objectKey, clientId)) throw new NotFoundException();
    const file = await this.storage.openBoundedObject(row.objectKey, POD_MAX_BYTES + 1024);
    if (!file) throw new NotFoundException('The file could not be found in storage.');
    const { type, inline } = podServeAs(row.contentType);
    return { stream: file.stream, size: file.size, type, inline, fileName: row.fileName };
  }

  /** Physical gifts only (owner scope) + an upload-able status — checked before any byte is stored. */
  private assertUploadable(order: PodOrder): void {
    if (!isPhysicalGift(order)) throw new BadRequestException(POD_PHYSICAL_ONLY_MESSAGE);
    if (!POD_UPLOAD_STATUSES.includes(order.status)) throw new BadRequestException(podUploadStatusMessage(order.status));
  }

  private async liveRow(podId: string): Promise<PodRow> {
    const row = await this.prisma.redemptionOrderPod.findUnique({ where: { id: podId }, select: POD_ROW_SELECT });
    if (!row || row.removedAt) throw new NotFoundException('File not found');
    return row;
  }

  /** GET /v1/rewards/pod/:podId/file — Gifsy operator / client admin. */
  async streamForPortal(user: JwtPayload, podId: string): Promise<PodStream> {
    const viewer = await this.viewer(user);
    const row = await this.liveRow(podId);
    // Scope through the ORDER (same rule as the list) — a file of an out-of-scope order is a 404.
    const order = await this.findOrderForPortal(user, viewer, row.orderId);
    return this.openRow(row, order.clientId);
  }

  /** GET /v1/vendor/pod/:podId/file — the fulfilling vendor, inside the PII window. */
  async streamForVendor(user: JwtPayload, podId: string): Promise<PodStream> {
    const row = await this.liveRow(podId);
    const { order, withheld } = await this.findOrderForVendor(user, row.orderId);
    if (withheld) throw new ForbiddenException(PodService.VENDOR_WINDOW_CLOSED);
    return this.openRow(row, order.clientId);
  }

  /**
   * GET /v1/pod/view?token= — PUBLIC (no login), authorised SOLELY by a 15-day token for one file. ANY failure is a
   * bare 404 (bad / expired / tampered token, wrong type, removed file, tenant mismatch, missing object) so the route
   * never reveals why or whether a file exists.
   */
  async streamByToken(token: unknown): Promise<PodStream> {
    const deny = () => new NotFoundException();
    const claims = verifyPodViewToken(this.jwt, this.config.get<string>('JWT_SECRET'), token);
    if (!claims) throw deny();
    const row = await this.prisma.redemptionOrderPod.findUnique({
      where: { id: claims.podId },
      select: { ...POD_ROW_SELECT, order: { select: { partner: { select: { clientId: true } } } } },
    });
    if (!row || row.removedAt) throw deny();
    // The token's tenant, the row's tenant and the order's real tenant must all agree.
    if (row.clientId !== claims.clientId || row.order?.partner?.clientId !== claims.clientId) throw deny();
    try {
      return await this.openRow(row, claims.clientId);
    } catch {
      throw deny();
    }
  }

  // ─── Upload ─────────────────────────────────────────────────────────────────────────────────────────────────

  /** Validate EVERY file (count, empty, size, sniffed type) before storing any — one bad file fails the request. */
  private validate(files: Express.Multer.File[] | undefined): ReadyFile[] {
    const incoming = (files ?? []).filter(Boolean);
    if (incoming.length === 0) throw new BadRequestException('Choose a file to upload.');
    // ONE file per request (memory: at most ~10 MB buffered per request); the portal sends files one at a time.
    if (incoming.length > POD_FILES_PER_REQUEST) {
      throw new BadRequestException('Upload one file at a time.');
    }
    return incoming.map((f) => {
      const name = f.originalname || 'file';
      if (!f.buffer?.length) throw new BadRequestException(`"${name}" is empty.`);
      if (f.size > POD_MAX_BYTES || f.buffer.length > POD_MAX_BYTES) {
        throw new BadRequestException(`"${name}" is larger than 10 MB.`);
      }
      // The client's mimetype and extension are untrusted: the type comes from the bytes only.
      const sniffed = sniffFileType(f.buffer);
      if (!sniffed || !POD_ALLOWED_MIME.has(sniffed.mime)) {
        throw new BadRequestException(`"${name}" is not a PDF, JPG or PNG file (checked from the file's contents).`);
      }
      return { buffer: f.buffer, size: f.buffer.length, mime: sniffed.mime, ext: sniffed.ext, fileName: podDisplayName(name, sniffed.ext) };
    });
  }

  /**
   * Store + record files. Objects are written FIRST (outside any transaction); then ONE transaction takes a per-order
   * advisory lock, re-checks the order (status / vendor assignment) and the LIVE count, and inserts the rows + one
   * audit row per file. Two concurrent uploads therefore serialise on the lock and can never exceed the cap. On any
   * failure the just-written objects are deleted (best effort) — no row, no orphan.
   */
  private async store(
    actor: { userId: string; vendorId: string | null; role: string; assumed: boolean; via: 'portal' | 'vendor' },
    order: PodOrder & { clientId: string },
    ready: ReadyFile[],
    recheck: Prisma.RedemptionOrderWhereInput,
  ): Promise<void> {
    const written: string[] = [];
    try {
      const planned: Array<ReadyFile & { key: string }> = [];
      for (const f of ready) {
        const key = this.storage.generateKey(`${POD_KEY_PREFIX}${order.clientId}`, `pod.${f.ext}`);
        if (!isPodKeyForClient(key, order.clientId)) throw new Error(`POD key shape check failed for ${key}`);
        await this.storage.uploadFile(f.buffer, key, f.mime);
        written.push(key);
        planned.push({ ...f, key });
      }

      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`redemption-order-pod:${order.id}`}, 0))`;
        const fresh = await tx.redemptionOrder.findFirst({ where: { id: order.id, ...recheck }, select: { status: true } });
        if (!fresh) throw new NotFoundException('Order not found');
        if (!POD_UPLOAD_STATUSES.includes(fresh.status)) throw new BadRequestException(podUploadStatusMessage(fresh.status));
        const live = await tx.redemptionOrderPod.count({ where: { orderId: order.id, removedAt: null } });
        if (live + planned.length > POD_MAX_FILES) {
          const room = Math.max(0, POD_MAX_FILES - live);
          throw new BadRequestException(
            room === 0
              ? `This order already has the maximum of ${POD_MAX_FILES} proof-of-delivery files — nothing was added.${
                  actor.via === 'vendor' ? ' Contact Gifsy to remove a wrong file.' : ''
                }`
              : `This order has ${live} of ${POD_MAX_FILES} proof-of-delivery files — you can add ${room} more. Nothing was added.`,
          );
        }
        for (const f of planned) {
          const created = await tx.redemptionOrderPod.create({
            data: {
              orderId: order.id,
              clientId: order.clientId,
              objectKey: f.key,
              fileName: f.fileName,
              contentType: f.mime,
              sizeBytes: f.size,
              uploadedByUserId: actor.userId,
              uploadedByVendorId: actor.vendorId,
            },
            select: { id: true },
          });
          await tx.auditLog.create({
            data: {
              action: 'CREATE',
              entityType: POD_AUDIT_ENTITY,
              entityId: created.id,
              actorId: actor.userId,
              metadata: {
                event: 'POD_UPLOADED',
                orderId: order.id,
                orderNumber: order.orderNumber,
                clientId: order.clientId,
                fileName: f.fileName,
                contentType: f.mime,
                sizeBytes: f.size,
                via: actor.via,
                actorRole: actor.role,
                assumed: actor.assumed,
                ...(actor.vendorId ? { vendorId: actor.vendorId } : {}),
              },
            },
          });
        }
      });
    } catch (e) {
      const cleanup = await Promise.allSettled(written.map((k) => this.storage.deleteFile(k)));
      cleanup.forEach((r, i) => {
        if (r.status === 'rejected') {
          // An ORPHANED object (stored, never recorded). No sweeper — this line is the record: never silent.
          this.logger.error(
            `POD ORPHAN: could not delete stored object after a rejected upload — key=${written[i]} order=${order.id} client=${order.clientId}: ${(r.reason as Error)?.message ?? r.reason}`,
          );
        }
      });
      if (written.length && !(e instanceof BadRequestException || e instanceof NotFoundException)) {
        this.logger.error(`POD upload failed for order ${order.id}: ${(e as Error).message}`);
      }
      throw e;
    }
  }

  /** POST /v1/rewards/orders/:id/pod — Gifsy operator only. */
  async uploadForPortal(user: JwtPayload, orderId: string, files: Express.Multer.File[] | undefined): Promise<PodListDto> {
    await this.requireOperator(user);
    const ready = this.validate(files);
    const order = await this.findOrderForPortal(user, { kind: 'operator' }, orderId);
    this.assertUploadable(order);
    await this.store(
      { userId: user.sub, vendorId: null, role: user.role, assumed: !!user.assumed, via: 'portal' },
      order,
      ready,
      { partner: { clientId: order.clientId } },
    );
    return this.listForPortal(user, orderId);
  }

  /** POST /v1/vendor/orders/:id/pod — the fulfilling vendor, inside the PII window. */
  async uploadForVendor(user: JwtPayload, orderId: string, files: Express.Multer.File[] | undefined): Promise<PodListDto> {
    const { order, scope, withheld } = await this.findOrderForVendor(user, orderId);
    if (withheld) throw new ForbiddenException(PodService.VENDOR_WINDOW_CLOSED);
    const ready = this.validate(files);
    this.assertUploadable(order);
    await this.store(
      { userId: user.sub, vendorId: scope.vendorId, role: user.role, assumed: false, via: 'vendor' },
      order,
      ready,
      // Re-pinned under the lock: still assigned to THIS vendor in THIS tenant.
      { fulfilledByVendorId: scope.vendorId, partner: { clientId: scope.clientId } },
    );
    return this.listForVendor(user, orderId);
  }

  // ─── Remove (Gifsy only, soft) ──────────────────────────────────────────────────────────────────────────────

  /**
   * DELETE /v1/rewards/orders/:id/pod/:podId — Gifsy operator only. SOFT remove (removedAt + removedByUserId), audited;
   * the stored object is KEPT. A file already removed (or of another order / tenant) → 404.
   */
  async remove(user: JwtPayload, orderId: string, podId: string, reason?: string): Promise<PodListDto> {
    await this.requireOperator(user);
    const order = await this.findOrderForPortal(user, { kind: 'operator' }, orderId);
    const why = (reason ?? '').trim().slice(0, 500) || null;
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.redemptionOrderPod.findFirst({
        where: { id: podId, orderId: order.id, clientId: order.clientId },
        select: { id: true, fileName: true, removedAt: true },
      });
      if (!row || row.removedAt) throw new NotFoundException('File not found — it may already have been removed.');
      const claim = await tx.redemptionOrderPod.updateMany({
        where: { id: row.id, removedAt: null },
        data: { removedAt: new Date(), removedByUserId: user.sub },
      });
      if (claim.count === 0) throw new NotFoundException('File not found — it may already have been removed.');
      await tx.auditLog.create({
        data: {
          action: 'DELETE',
          entityType: POD_AUDIT_ENTITY,
          entityId: row.id,
          actorId: user.sub,
          metadata: {
            event: 'POD_REMOVED',
            orderId: order.id,
            orderNumber: order.orderNumber,
            clientId: order.clientId,
            fileName: row.fileName,
            reason: why,
            actorRole: user.role,
            assumed: !!user.assumed,
            objectKept: true,
          },
        },
      });
    });
    return this.listForPortal(user, orderId);
  }
}
