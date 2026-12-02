import { Readable } from 'node:stream';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { PodService } from './pod.service';
import { POD_MAX_BYTES, mintPodViewToken, podDownloadName, podLinkExpiresAt, podViewerKind } from './pod.helpers';

/**
 * PodService — access matrix, the 5-file cap under concurrency, magic-byte sniffing, size, the public token, the
 * vendor PII window, soft remove. A small in-memory Prisma models exactly the queries the service makes.
 */

const SECRET = 'pod-test-secret';
const DAY = 86_400_000;
const now = () => Date.now();

// ── Bytes ──────────────────────────────────────────────────────────────────────────────────────────────────────
const PDF = Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj\n<<>>\nendobj\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
const EXE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]); // "MZ" — a Windows executable
const GIF = Buffer.from('GIF89a......');

const file = (buffer: Buffer, originalname = 'proof.pdf', mimetype = 'application/pdf') =>
  ({ buffer, originalname, mimetype, size: buffer.length }) as Express.Multer.File;

// ── Users ──────────────────────────────────────────────────────────────────────────────────────────────────────
const OWNER: JwtPayload = { sub: 'u-owner', role: 'GIFSY_ADMIN', clientId: 'gifsy', phone: '', name: 'Owner' };
const OWNER_IN_BAJAJ: JwtPayload = { ...OWNER, clientId: 'bajaj', assumed: true };
const OWNER_IN_DEOLEO: JwtPayload = { ...OWNER, clientId: 'deoleo', assumed: true };
const STAFF_ORDERS: JwtPayload = { sub: 'u-staff', role: 'GIFSY_STAFF', clientId: 'bajaj', assumed: true, phone: '', name: 'S', gifsyRoleId: 'role-orders' };
const STAFF_READONLY: JwtPayload = { ...STAFF_ORDERS, sub: 'u-ro', gifsyRoleId: 'role-ro' };
const STAFF_UNASSUMED: JwtPayload = { ...STAFF_ORDERS, clientId: 'gifsy', assumed: false };
const BAJAJ_ADMIN: JwtPayload = { sub: 'u-ca', role: 'CLIENT_ADMIN', clientId: 'bajaj', phone: '', name: 'CA' };
const DEOLEO_ADMIN: JwtPayload = { sub: 'u-cd', role: 'CLIENT_ADMIN', clientId: 'deoleo', phone: '', name: 'CD' };
const MEMBER: JwtPayload = { sub: 'u-m', role: 'WHOLESALER', clientId: 'bajaj', phone: '', name: 'M' };
const MIS: JwtPayload = { sub: 'u-mis', role: 'MIS_USER', clientId: 'bajaj', phone: '', name: 'MIS' };
const VENDOR_A: JwtPayload = { sub: 'u-va', role: 'VENDOR', clientId: 'bajaj', vendorId: 'v-a', phone: '', name: 'VA' };
const VENDOR_B: JwtPayload = { sub: 'u-vb', role: 'VENDOR', clientId: 'bajaj', vendorId: 'v-b', phone: '', name: 'VB' };

// ── World ──────────────────────────────────────────────────────────────────────────────────────────────────────
type Row = Record<string, any>;

interface World {
  orders: Row[];
  pods: Row[];
  audits: Row[];
  objects: Map<string, { bytes: Buffer; type: string }>;
  vendors: Row[];
  grants: Row[];
}

function order(over: Row = {}): Row {
  return {
    id: 'o-1',
    orderNumber: 'BAJ-1',
    status: 'DELIVERED',
    redemptionMode: 'PHYSICAL_GIFT',
    fulfilmentChannel: 'GIFSY_WAREHOUSE',
    podUrl: null,
    fulfilledByVendorId: 'v-a',
    deliveredAt: new Date(now() - 2 * DAY),
    cancelledAt: null,
    updatedAt: new Date(now() - 2 * DAY),
    statusHistory: [],
    partner: { clientId: 'bajaj' },
    ...over,
  };
}

function world(): World {
  return {
    orders: [order(), order({ id: 'o-deo', orderNumber: 'DEO-1', partner: { clientId: 'deoleo' }, fulfilledByVendorId: null })],
    pods: [],
    audits: [],
    objects: new Map(),
    vendors: [
      { id: 'v-a', status: 'ACTIVE' },
      { id: 'v-b', status: 'ACTIVE' },
    ],
    grants: [
      { vendorId: 'v-a', clientId: 'bajaj', status: 'ACTIVE' },
      { vendorId: 'v-b', clientId: 'bajaj', status: 'ACTIVE' },
    ],
  };
}

/** Does an order row satisfy the (small set of) WHERE shapes the service uses? */
function orderMatches(o: Row, where: Row): boolean {
  if (where.id && o.id !== where.id) return false;
  if (where.id?.in && !where.id.in.includes(o.id)) return false;
  if (where.partner?.clientId && o.partner.clientId !== where.partner.clientId) return false;
  if ('fulfilledByVendorId' in where && o.fulfilledByVendorId !== where.fulfilledByVendorId) return false;
  if (where.status?.not && o.status === where.status.not) return false;
  return true;
}

function pick(row: Row, select?: Row): Row {
  if (!select) return { ...row };
  const out: Row = {};
  for (const k of Object.keys(select)) {
    if (k === 'statusHistory') out[k] = row.statusHistory ?? [];
    else if (k === 'order') out[k] = row.__order;
    else out[k] = row[k];
  }
  return out;
}

function prismaFor(w: World) {
  // The advisory lock: a per-key promise chain held until the transaction callback settles.
  const locks = new Map<string, Promise<void>>();
  let txRelease: (() => void) | null = null;
  const podModel = {
    findMany: jest.fn(async ({ where }: Row) =>
      w.pods
        .filter((p) => p.orderId === where.orderId && p.clientId === where.clientId && (where.removedAt === null ? !p.removedAt : true))
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
        .map((r) => ({ ...r })),
    ),
    findUnique: jest.fn(async ({ where, select }: Row) => {
      const r = w.pods.find((p) => p.id === where.id);
      if (!r) return null;
      const ord = w.orders.find((o) => o.id === r.orderId);
      return pick({ ...r, __order: ord ? { partner: { clientId: ord.partner.clientId } } : null }, select);
    }),
    findFirst: jest.fn(async ({ where }: Row) => {
      return w.pods.find((p) => p.id === where.id && p.orderId === where.orderId && p.clientId === where.clientId) ?? null;
    }),
    count: jest.fn(async ({ where }: Row) => w.pods.filter((p) => p.orderId === where.orderId && !p.removedAt).length),
    create: jest.fn(async ({ data }: Row) => {
      const row = { id: `pod-${w.pods.length + 1}`, createdAt: new Date(now() + w.pods.length), removedAt: null, ...data };
      w.pods.push(row);
      return { id: row.id };
    }),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const r = w.pods.find((p) => p.id === where.id && !p.removedAt);
      if (!r) return { count: 0 };
      Object.assign(r, data);
      return { count: 1 };
    }),
  };
  const prisma: Row = {
    redemptionOrder: {
      findFirst: jest.fn(async ({ where, select }: Row) => {
        const o = w.orders.find((x) => orderMatches(x, where));
        return o ? pick(o, select) : null;
      }),
    },
    redemptionOrderPod: podModel,
    vendor: { findFirst: jest.fn(async ({ where }: Row) => w.vendors.find((v) => v.id === where.id) ?? null) },
    vendorTenantGrant: {
      findFirst: jest.fn(async ({ where }: Row) =>
        w.grants.find((g) => g.vendorId === where.vendorId && g.clientId === where.clientId && g.status === where.status) ?? null,
      ),
    },
    auditLog: { create: jest.fn(async ({ data }: Row) => { w.audits.push(data); return data; }) },
  };
  prisma.$executeRaw = jest.fn(async (strings: TemplateStringsArray, key: string) => {
    // SELECT pg_advisory_xact_lock(hashtextextended(<key>, 0)) — wait for the previous holder, then hold.
    const prev = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    locks.set(key, prev.then(() => held));
    await prev;
    txRelease = release;
    return 1;
  });
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    let myRelease: (() => void) | null = null;
    const tx = new Proxy(prisma, {
      get(target, prop) {
        if (prop === '$executeRaw') {
          return async (...args: unknown[]) => {
            const r = await (target.$executeRaw as (...a: unknown[]) => Promise<number>)(...args);
            myRelease = txRelease;
            return r;
          };
        }
        return target[prop as string];
      },
    });
    try {
      return await fn(tx);
    } finally {
      (myRelease as (() => void) | null)?.();
    }
  });
  return prisma;
}

function storageFor(w: World) {
  let n = 0;
  return {
    generateKey: jest.fn((folder: string, name: string) => {
      const ym = new Date().toISOString().slice(0, 7);
      return `${folder}/${ym}/uuid${++n}-${name.replace(/\.[^.]+$/, '')}${name.match(/\.[^.]+$/)?.[0] ?? ''}`;
    }),
    uploadFile: jest.fn(async (bytes: Buffer, key: string, type: string) => {
      // Let concurrent uploads interleave (real GCS writes take time).
      await new Promise((r) => setTimeout(r, 5));
      w.objects.set(key, { bytes, type });
      return `gs://${key}`;
    }),
    deleteFile: jest.fn(async (key: string) => {
      w.objects.delete(key);
    }),
    openBoundedObject: jest.fn(async (key: string) => {
      const o = w.objects.get(key);
      return o ? { stream: Readable.from([o.bytes]), size: o.bytes.length, contentType: o.type } : null;
    }),
  };
}

function setup(w = world()) {
  const prisma = prismaFor(w);
  const storage = storageFor(w);
  const jwt = new JwtService({});
  const config = { get: (k: string) => (k === 'JWT_SECRET' ? SECRET : undefined) };
  const roles = {
    getPermissions: jest.fn(async (id?: string) =>
      new Set(id === 'role-orders' ? ['rewards:read', 'rewards:manage_orders'] : id === 'role-ro' ? ['rewards:read'] : []),
    ),
  };
  const svc = new PodService(prisma as never, storage as never, jwt, config as never, roles as never);
  return { svc, prisma, storage, w, jwt };
}

/** Seed a live POD (bytes in storage) on an order. */
function seedPod(w: World, over: Row = {}): Row {
  const clientId = over.clientId ?? 'bajaj';
  const key = over.objectKey ?? `pod/${clientId}/2026-11/seed-${w.pods.length + 1}-pod.pdf`;
  const row = {
    id: `seed-${w.pods.length + 1}`,
    orderId: 'o-1',
    clientId,
    objectKey: key,
    fileName: 'proof.pdf',
    contentType: 'application/pdf',
    sizeBytes: PDF.length,
    createdAt: new Date(now() - DAY + w.pods.length),
    removedAt: null,
    uploadedByVendorId: null,
    ...over,
  };
  w.pods.push(row);
  w.objects.set(key, { bytes: PDF, type: row.contentType });
  return row;
}

async function drain(s: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

// ─── Access matrix ───────────────────────────────────────────────────────────────────────────────────────────────
describe('PodService — access matrix', () => {
  it('Gifsy owner: un-assumed = any tenant; assumed = only that tenant', async () => {
    const { svc, w } = setup();
    seedPod(w);
    expect((await svc.listForPortal(OWNER, 'o-1')).files).toHaveLength(1);
    expect((await svc.listForPortal(OWNER, 'o-deo')).files).toHaveLength(0);
    expect((await svc.listForPortal(OWNER_IN_BAJAJ, 'o-1')).canUpload).toBe(true);
    await expect(svc.listForPortal(OWNER_IN_DEOLEO, 'o-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('Gifsy staff: with rewards:manage_orders (assumed) may upload/remove; read-only staff and un-assumed staff may not', async () => {
    const { svc, w } = setup();
    seedPod(w);
    const list = await svc.listForPortal(STAFF_ORDERS, 'o-1');
    expect(list.canUpload).toBe(true);
    expect(list.canRemove).toBe(true);
    await expect(svc.listForPortal(STAFF_READONLY, 'o-1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.uploadForPortal(STAFF_READONLY, 'o-1', [file(PDF)])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.streamForPortal(STAFF_READONLY, w.pods[0].id)).rejects.toBeInstanceOf(ForbiddenException);
    // Un-assumed staff are pinned to their home tenant ('gifsy') → no tenant order is in scope.
    await expect(svc.listForPortal(STAFF_UNASSUMED, 'o-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('client admin: views its OWN tenant only, never uploads or removes', async () => {
    const { svc, w } = setup();
    const p = seedPod(w);
    const list = await svc.listForPortal(BAJAJ_ADMIN, 'o-1');
    expect(list.files.map((f) => f.id)).toEqual([p.id]);
    expect(list.canUpload).toBe(false);
    expect(list.canRemove).toBe(false);
    const f = await svc.streamForPortal(BAJAJ_ADMIN, p.id);
    expect((await drain(f.stream)).equals(PDF)).toBe(true);
    await expect(svc.uploadForPortal(BAJAJ_ADMIN, 'o-1', [file(PDF)])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.remove(BAJAJ_ADMIN, 'o-1', p.id)).rejects.toBeInstanceOf(ForbiddenException);
    // Another tenant's admin: the order and the file are invisible (404, no leak).
    await expect(svc.listForPortal(DEOLEO_ADMIN, 'o-1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.streamForPortal(DEOLEO_ADMIN, p.id)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('members, MIS and sales are refused', async () => {
    const { svc, w } = setup();
    const p = seedPod(w);
    for (const u of [MEMBER, MIS, { ...MEMBER, role: 'SALES_ASM' }]) {
      await expect(svc.listForPortal(u, 'o-1')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.streamForPortal(u, p.id)).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('vendor: its own order inside the PII window — list, view, upload; never another vendor\'s order', async () => {
    const { svc, w } = setup();
    const p = seedPod(w);
    const list = await svc.listForVendor(VENDOR_A, 'o-1');
    expect(list.files).toHaveLength(1);
    expect(list.canUpload).toBe(true);
    expect(list.canRemove).toBe(false);
    expect((await drain((await svc.streamForVendor(VENDOR_A, p.id)).stream)).equals(PDF)).toBe(true);
    await svc.uploadForVendor(VENDOR_A, 'o-1', [file(PNG, 'pod.png', 'image/png')]);
    expect(w.pods.filter((x) => !x.removedAt)).toHaveLength(2);
    expect(w.pods[1].uploadedByVendorId).toBe('v-a');
    // Vendor B does not fulfil o-1.
    await expect(svc.listForVendor(VENDOR_B, 'o-1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.streamForVendor(VENDOR_B, p.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.uploadForVendor(VENDOR_B, 'o-1', [file(PDF)])).rejects.toBeInstanceOf(NotFoundException);
    // A vendor login can never use the portal routes.
    await expect(svc.listForPortal(VENDOR_A, 'o-1')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('vendor: once the PII window has closed, files are withheld (list says so; view and upload refused)', async () => {
    const w = world();
    w.orders[0].deliveredAt = new Date(now() - 200 * DAY); // retention is 180 days after delivery
    const { svc } = setup(w);
    const p = seedPod(w);
    const list = await svc.listForVendor(VENDOR_A, 'o-1');
    expect(list.piiWithheld).toBe(true);
    expect(list.files).toEqual([]);
    expect(list.uploadBlockedReason).toMatch(/privacy window/);
    await expect(svc.streamForVendor(VENDOR_A, p.id)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.uploadForVendor(VENDOR_A, 'o-1', [file(PDF)])).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('vendor: suspended vendor or revoked grant → refused', async () => {
    const w = world();
    w.vendors[0].status = 'SUSPENDED';
    const { svc } = setup(w);
    await expect(svc.listForVendor(VENDOR_A, 'o-1')).rejects.toBeInstanceOf(ForbiddenException);
    const w2 = world();
    w2.grants[0].status = 'REVOKED';
    await expect(setup(w2).svc.listForVendor(VENDOR_A, 'o-1')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('vendor: a PENDING (unpaid) order is invisible', async () => {
    const w = world();
    w.orders[0].status = 'PENDING';
    await expect(setup(w).svc.listForVendor(VENDOR_A, 'o-1')).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ─── Upload: types, size, status, cap ────────────────────────────────────────────────────────────────────────────
describe('PodService — upload validation', () => {
  it('accepts PDF / JPG / PNG by their BYTES; stores under pod/<orderTenant>/<yyyy-mm>/ with the sniffed extension; audits each', async () => {
    const { svc, w } = setup();
    // The owner is un-assumed: the key folder is the ORDER's tenant (bajaj), never the caller's ('gifsy').
    await svc.uploadForPortal(OWNER, 'o-1', [file(PDF, 'a.pdf')]);
    await svc.uploadForPortal(OWNER, 'o-1', [file(JPG, 'photo.jpeg', 'image/jpeg')]);
    const res = await svc.uploadForPortal(OWNER, 'o-1', [file(PNG, 'scan.png', 'image/png')]);
    expect(res.files.map((f) => f.contentType)).toEqual(['application/pdf', 'image/jpeg', 'image/png']);
    expect(res.files.map((f) => f.fileName)).toEqual(['a.pdf', 'photo.jpg', 'scan.png']);
    const keys = w.pods.map((p) => p.objectKey);
    for (const k of keys) expect(k).toMatch(/^pod\/bajaj\/\d{4}-\d{2}\/uuid\d+-pod\.(pdf|jpg|png)$/);
    expect(w.audits.filter((a) => a.metadata.event === 'POD_UPLOADED')).toHaveLength(3);
    expect(w.audits[0]).toMatchObject({ action: 'CREATE', entityType: 'REDEMPTION_ORDER_POD', actorId: 'u-owner' });
    expect(w.audits[0].metadata).toMatchObject({ orderId: 'o-1', clientId: 'bajaj', via: 'portal', fileName: 'a.pdf' });
  });

  it('polyglot: the stored name ALWAYS takes the sniffed extension, never the uploader one', async () => {
    const { svc, w } = setup();
    await svc.uploadForPortal(OWNER, 'o-1', [file(PNG, 'invoice.html', 'text/html')]);
    await svc.uploadForPortal(OWNER, 'o-1', [file(PDF, '../../evil.svg.exe', 'image/svg+xml')]);
    await svc.uploadForPortal(OWNER, 'o-1', [file(JPG, '<script>.jpg', 'image/jpeg')]);
    expect(w.pods.map((p) => p.fileName)).toEqual(['invoice.png', 'evil svg.pdf', '_script_.jpg']);
    expect(w.pods.map((p) => p.contentType)).toEqual(['image/png', 'application/pdf', 'image/jpeg']);
  });

  it('a renamed .exe (and any non-PDF/JPG/PNG, e.g. GIF) is refused by its bytes — nothing stored', async () => {
    const { svc, w, storage } = setup();
    await expect(svc.uploadForPortal(OWNER, 'o-1', [file(EXE, 'proof.pdf', 'application/pdf')])).rejects.toThrow(/not a PDF, JPG or PNG/);
    await expect(svc.uploadForPortal(OWNER, 'o-1', [file(GIF, 'p.png', 'image/png')])).rejects.toThrow(BadRequestException);
    expect(storage.uploadFile).not.toHaveBeenCalled();
    expect(w.pods).toHaveLength(0);
  });

  it('ONE file per request (memory bound): two files in one request are refused, nothing stored', async () => {
    const { svc, w, storage } = setup();
    await expect(svc.uploadForPortal(OWNER, 'o-1', [file(PDF), file(PDF)])).rejects.toThrow(/one file at a time/);
    await expect(svc.uploadForVendor(VENDOR_A, 'o-1', [file(PDF), file(PDF)])).rejects.toThrow(/one file at a time/);
    expect(storage.uploadFile).not.toHaveBeenCalled();
    expect(w.pods).toHaveLength(0);
  });

  it('size: exactly 10 MB is accepted; one byte more is refused; empty is refused', async () => {
    const { svc, w } = setup();
    const exact = Buffer.concat([PDF, Buffer.alloc(POD_MAX_BYTES - PDF.length)]);
    await svc.uploadForPortal(OWNER, 'o-1', [file(exact)]);
    expect(w.pods).toHaveLength(1);
    const over = Buffer.concat([exact, Buffer.from([0])]);
    await expect(svc.uploadForPortal(OWNER, 'o-1', [file(over)])).rejects.toThrow(/larger than 10 MB/);
    await expect(svc.uploadForPortal(OWNER, 'o-1', [file(Buffer.alloc(0))])).rejects.toThrow(/empty/);
    await expect(svc.uploadForPortal(OWNER, 'o-1', [])).rejects.toThrow(/Choose a file/);
  });

  it('status: allowed on DISPATCHED / DELIVERED / RETURNED; refused (clearly) before dispatch and on CANCELLED', async () => {
    for (const [status, ok] of [['DISPATCHED', true], ['DELIVERED', true], ['RETURNED', true], ['CONFIRMED', false], ['PROCESSING', false], ['CANCELLED', false]] as const) {
      const w = world();
      w.orders[0].status = status;
      const { svc } = setup(w);
      const run = svc.uploadForPortal(OWNER, 'o-1', [file(PDF)]);
      if (ok) await expect(run).resolves.toBeTruthy();
      else await expect(run).rejects.toThrow(/can be added once the order is Dispatched/);
    }
  });

  it('PHYSICAL gifts only: a gift card, a digital voucher or a cash order is refused (portal + vendor) and the list says why', async () => {
    for (const over of [
      { redemptionMode: 'GIFT_CARD' },
      { redemptionMode: 'PHYSICAL_GIFT', fulfilmentChannel: 'DIGITAL_VOUCHER' },
      { redemptionMode: 'BANK_TRANSFER' },
    ]) {
      const w = world();
      Object.assign(w.orders[0], over);
      const { svc, storage } = setup(w);
      await expect(svc.uploadForPortal(OWNER, 'o-1', [file(PDF)])).rejects.toThrow(/only for physical gifts/);
      await expect(svc.uploadForVendor(VENDOR_A, 'o-1', [file(PDF)])).rejects.toThrow(/only for physical gifts/);
      expect(storage.uploadFile).not.toHaveBeenCalled();
      const list = await svc.listForPortal(OWNER, 'o-1');
      expect(list.canUpload).toBe(false);
      expect(list.uploadBlockedReason).toMatch(/only for physical gifts/);
    }
  });

  it('cap: a 6th live file is refused; a removed file frees a slot; a vendor is told to contact Gifsy', async () => {
    const { svc, w } = setup();
    for (let i = 0; i < 4; i++) seedPod(w);
    await svc.uploadForPortal(OWNER, 'o-1', [file(PDF)]);
    await expect(svc.uploadForPortal(OWNER, 'o-1', [file(PDF)])).rejects.toThrow(/maximum of 5/);
    await expect(svc.uploadForVendor(VENDOR_A, 'o-1', [file(PDF)])).rejects.toThrow(/Contact Gifsy to remove a wrong file/);
    const listFull = await svc.listForPortal(OWNER, 'o-1');
    expect(listFull.canUpload).toBe(false);
    expect(listFull.uploadBlockedReason).toMatch(/maximum of 5.*Remove one to add another/);
    expect((await svc.listForVendor(VENDOR_A, 'o-1')).uploadBlockedReason).toMatch(/Contact Gifsy to remove a wrong file/);
    await svc.remove(OWNER, 'o-1', w.pods[0].id, 'wrong photo');
    await expect(svc.uploadForPortal(OWNER, 'o-1', [file(PDF)])).resolves.toBeTruthy();
  });

  it('cap under CONCURRENCY: 4 live + two simultaneous uploads → exactly one wins; the loser stores nothing', async () => {
    const { svc, w, storage } = setup();
    for (let i = 0; i < 4; i++) seedPod(w);
    const results = await Promise.allSettled([
      svc.uploadForPortal(OWNER, 'o-1', [file(PDF)]),
      svc.uploadForPortal(OWNER_IN_BAJAJ, 'o-1', [file(PNG, 'a.png', 'image/png')]),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(BadRequestException);
    expect(String(rejected.reason.message)).toMatch(/maximum of 5 .*nothing was added/);
    expect(w.pods.filter((p) => !p.removedAt)).toHaveLength(5);
    // The loser's already-written object was deleted — no orphan.
    expect(storage.deleteFile).toHaveBeenCalledTimes(1);
    expect(w.objects.size).toBe(5);
  });

  it('a storage failure rolls back: no row, no object', async () => {
    const { svc, w, storage } = setup();
    storage.uploadFile.mockImplementationOnce(async () => { throw new Error('GCS down'); });
    await expect(svc.uploadForPortal(OWNER, 'o-1', [file(PDF)])).rejects.toThrow('GCS down');
    expect(w.pods).toHaveLength(0);
    expect(w.objects.size).toBe(0);
  });

  it('an object that cannot be deleted after a rejected upload is logged at ERROR level with its key (never silent)', async () => {
    const { svc, w, storage } = setup();
    for (let i = 0; i < 5; i++) seedPod(w);
    storage.deleteFile.mockImplementationOnce(async () => { throw new Error('permission denied'); });
    const errSpy = jest
      .spyOn((svc as unknown as { logger: { error: (m: string) => void } }).logger, 'error')
      .mockImplementation(() => undefined);
    await expect(svc.uploadForPortal(OWNER, 'o-1', [file(PDF)])).rejects.toThrow(/maximum of 5/);
    const line = errSpy.mock.calls.map((c) => String(c[0])).find((m) => m.startsWith('POD ORPHAN'));
    expect(line).toMatch(/key=pod\/bajaj\/\d{4}-\d{2}\/uuid\d+-pod\.pdf order=o-1 client=bajaj: permission denied/);
  });
});

// ─── The ONE viewer rule (also used by the Redemption report for its POD links) ───────────────────────────────────
describe('podViewerKind — shared rule', () => {
  const perms = async (id?: string) => new Set(id === 'role-orders' ? ['rewards:manage_orders'] : ['rewards:read']);
  it('operator / client admin / nobody', async () => {
    expect(await podViewerKind(OWNER, perms)).toBe('operator');
    expect(await podViewerKind(STAFF_ORDERS, perms)).toBe('operator');
    expect(await podViewerKind(STAFF_READONLY, perms)).toBeNull();
    expect(await podViewerKind(STAFF_ORDERS)).toBeNull(); // no permission resolver → fail closed
    expect(await podViewerKind(BAJAJ_ADMIN, perms)).toBe('clientAdmin');
    expect(await podViewerKind({ ...BAJAJ_ADMIN, clientId: '' }, perms)).toBeNull();
    for (const u of [MIS, MEMBER, VENDOR_A]) expect(await podViewerKind(u, perms)).toBeNull();
  });

  it('download names: sanitised base + the STORED type\'s extension (never the uploader\'s)', () => {
    expect(podDownloadName('invoice.html', 'image/png')).toBe('invoice.png');
    expect(podDownloadName('x"; filename=evil.html', 'application/pdf')).toBe('x_ filename_evil.pdf');
    expect(podDownloadName('', 'image/jpeg')).toBe('pod.jpg');
    expect(podDownloadName('a.pdf', 'text/html')).toBe('a.bin');
  });
});

// ─── Remove ──────────────────────────────────────────────────────────────────────────────────────────────────────
describe('PodService — remove (Gifsy only, soft)', () => {
  it('soft-removes, audits with the reason, KEEPS the stored object; a second remove is a 404', async () => {
    const { svc, w, storage } = setup();
    const p = seedPod(w);
    const res = await svc.remove(STAFF_ORDERS, 'o-1', p.id, '  wrong order  ');
    expect(res.files).toHaveLength(0);
    expect(p.removedAt).toBeInstanceOf(Date);
    expect(p.removedByUserId).toBe('u-staff');
    expect(storage.deleteFile).not.toHaveBeenCalled();
    expect(w.objects.has(p.objectKey)).toBe(true);
    expect(w.audits.at(-1)).toMatchObject({ action: 'DELETE', entityId: p.id, metadata: expect.objectContaining({ event: 'POD_REMOVED', reason: 'wrong order', objectKept: true }) });
    await expect(svc.remove(STAFF_ORDERS, 'o-1', p.id)).rejects.toBeInstanceOf(NotFoundException);
    // A removed file can no longer be viewed by anyone.
    await expect(svc.streamForPortal(OWNER, p.id)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('an assumed operator cannot remove another tenant\'s file', async () => {
    const { svc, w } = setup();
    const p = seedPod(w);
    await expect(svc.remove(OWNER_IN_DEOLEO, 'o-1', p.id)).rejects.toBeInstanceOf(NotFoundException);
    expect(p.removedAt).toBeNull();
  });
});

// ─── Public token ────────────────────────────────────────────────────────────────────────────────────────────────
describe('PodService — public 15-day link', () => {
  it('a valid token streams exactly its file (images inline, PDF as a download)', async () => {
    const { svc, w, jwt } = setup();
    const p = seedPod(w);
    const token = mintPodViewToken(jwt, SECRET, p.id, 'bajaj', new Date());
    const f = await svc.streamByToken(token);
    expect(f.type).toBe('application/pdf');
    expect(f.inline).toBe(false);
    expect((await drain(f.stream)).equals(PDF)).toBe(true);
  });

  it('expires 15 days after issue (relative to now)', async () => {
    const { svc, w, jwt } = setup();
    const p = seedPod(w);
    const issued = new Date(now() - 15 * DAY - 60_000); // issued 15 days + 1 minute ago
    expect(podLinkExpiresAt(issued).getTime()).toBeLessThan(now());
    await expect(svc.streamByToken(mintPodViewToken(jwt, SECRET, p.id, 'bajaj', issued))).rejects.toBeInstanceOf(NotFoundException);
    const fresh = new Date(now() - 14 * DAY);
    await expect(svc.streamByToken(mintPodViewToken(jwt, SECRET, p.id, 'bajaj', fresh))).resolves.toBeTruthy();
  });

  it('tampered, wrong-secret, wrong-type, wrong-tenant, alg:none and missing tokens → bare 404', async () => {
    const { svc, w, jwt } = setup();
    const p = seedPod(w);
    const good = mintPodViewToken(jwt, SECRET, p.id, 'bajaj', new Date());
    const [h, body, sig] = good.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), sub: 'seed-999' })).toString('base64url');
    const cases = [
      `${h}.${forged}.${sig}`, // payload edited, old signature
      mintPodViewToken(jwt, 'other-secret', p.id, 'bajaj', new Date()),
      jwt.sign({ sub: p.id, clientId: 'bajaj', typ: 'docview' }, { secret: SECRET, expiresIn: '1d' }),
      mintPodViewToken(jwt, SECRET, p.id, 'deoleo', new Date()), // the file is bajaj's
      `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${body}.`,
      '',
      undefined,
    ];
    for (const t of cases) {
      const err = await svc.streamByToken(t).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotFoundException);
      expect((err as NotFoundException).message).toBe('Not Found');
    }
  });

  it('a removed file, or a row whose key is outside its tenant folder, is a 404 even with a valid token', async () => {
    const { svc, w, jwt } = setup();
    const removed = seedPod(w, { removedAt: new Date() });
    await expect(svc.streamByToken(mintPodViewToken(jwt, SECRET, removed.id, 'bajaj', new Date()))).rejects.toBeInstanceOf(NotFoundException);
    const misplaced = seedPod(w, { objectKey: 'pod/deoleo/2026-11/x-pod.pdf' });
    await expect(svc.streamByToken(mintPodViewToken(jwt, SECRET, misplaced.id, 'bajaj', new Date()))).rejects.toBeInstanceOf(NotFoundException);
    const traversal = seedPod(w, { objectKey: 'pod/bajaj/2026-11/../../kyc/x.pdf' });
    await expect(svc.streamByToken(mintPodViewToken(jwt, SECRET, traversal.id, 'bajaj', new Date()))).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ─── No POD flag on the list ─────────────────────────────────────────────────────────────────────────────────────
describe('PodService — "No POD" + legacy link on the list', () => {
  it('Delivered physical gift with nothing → noPod; a legacy typed link counts as proof and is returned read-only', async () => {
    const w = world();
    const { svc } = setup(w);
    expect((await svc.listForPortal(OWNER, 'o-1')).noPod).toBe(true);
    w.orders[0].podUrl = 'https://old.example/pod.jpg';
    const l = await svc.listForPortal(OWNER, 'o-1');
    expect(l.noPod).toBe(false);
    expect(l.legacyPodUrl).toBe('https://old.example/pod.jpg');
  });

  it('not flagged before delivery or for a gift card', async () => {
    const w = world();
    w.orders[0].status = 'DISPATCHED';
    expect((await setup(w).svc.listForPortal(OWNER, 'o-1')).noPod).toBe(false);
    const w2 = world();
    w2.orders[0].redemptionMode = 'GIFT_CARD';
    expect((await setup(w2).svc.listForPortal(OWNER, 'o-1')).noPod).toBe(false);
  });
});
