/**
 * Unit tests for visibility-guide.service.ts (Lane A — editor API core): gates (role / visibility ON /
 * PHOTO_APPROVAL), client pinning (other client's ids → 404), month locks, optimistic concurrency (409),
 * audit rows written on the TRANSACTION client, grid validation with the form's real photo field ids,
 * campaigns (locks / End now / delete), the 60 s cache + bust on write, outlet values, preview, history,
 * the guide media folder, and the tenant wipe steps. Months are computed relative to "now" (IST).
 *
 * Run: npx jest src/visibility/visibility-guide.service.spec.ts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  VisibilityGuideService,
  GUIDE_CACHE_TTL_MS,
  GUIDE_CURRENT_MONTH_NEEDS_COPY,
  GUIDE_SWITCH_GIFSY_ONLY,
  shiftGuideMonth,
} from './visibility-guide.service';
import { VisibilityMediaService } from './visibility-media.service';
import { GUIDE_CONFLICT_MESSAGE } from './visibility-guide.types';
import { istMonthKey } from '../common/ist-date';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { JwtPayload } from '../common/decorators/current-user.decorator';

const CUR = istMonthKey(new Date());
const PREV = shiftGuideMonth(CUR, -1);
const NEXT = shiftGuideMonth(CUR, 1);
const LATER = shiftGuideMonth(CUR, 3);
const T = 't1';
const IMG = `visibility-media/${T}/guide/${CUR}/abc-guide.jpg`;
const FOREIGN_IMG = `visibility-media/t2/guide/${CUR}/abc-guide.jpg`;
const STAMP = new Date('2026-01-01T00:00:00.000Z');

function delegate() {
  return {
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    deleteMany: jest.fn(),
    count: jest.fn(),
    groupBy: jest.fn(),
  };
}

function makeDb() {
  return {
    visibilityGuide: delegate(),
    visibilityGuideVersion: delegate(),
    visibilityGuideCampaign: delegate(),
    visibilityForm: delegate(),
    outlet: delegate(),
    user: delegate(),
    auditLog: delegate(),
  };
}

const gifsy: JwtPayload = { sub: 'g1', role: 'GIFSY_ADMIN', clientId: T, phone: '9', name: 'G', assumed: true };
const clientAdmin: JwtPayload = { sub: 'c1', role: 'CLIENT_ADMIN', clientId: T, phone: '9', name: 'C' };

const FORM = {
  captureGpsOnSubmit: false,
  fields: [
    { id: 'p1', type: 'CAMERA', label: 'Photo 1', required: true, order: 1 },
    {
      id: 'p2', type: 'CAMERA', label: 'Photo 2', required: true, order: 2,
      visibleWhen: { fieldId: '__subProgram__', op: 'eq', value: 'Privilege' },
    },
  ],
};

function goodGrid(extra: Record<string, unknown> = {}) {
  return {
    brands: [{ code: 'ADHO', name: 'ADHO' }, { code: 'CNO_BLUE', name: 'CNO Blue' }],
    posmTypes: [{ code: 'WINDOW', label: 'Window' }, { code: 'SELF_TALKER', label: 'Self Talker' }],
    images: { 'ADHO|SELF_TALKER': IMG },
    programmeRules: [
      { id: 'priv', programName: 'SAMT', subProgram: 'Privilege', label: 'SAMT Privilege', posmType: 'SELF_TALKER', photoCount: 2 },
      { id: 'unnati', subProgram: 'Unnati', label: 'Unnati', posmType: 'WINDOW', photoCount: 1 },
    ],
    stateRows: [
      { label: 'Delhi', zone: 'North', outletStates: ['Delhi'], brands: { priv: ['ADHO', 'CNO_BLUE'], unnati: ['ADHO'] } },
    ],
    ...extra,
  };
}

function versionRow(over: Record<string, unknown> = {}) {
  return { id: 'v1', clientId: T, validFromMonth: CUR, grid: goodGrid(), createdById: 'g1', updatedById: 'g1', createdAt: STAMP, updatedAt: STAMP, ...over };
}

function campaignRow(over: Record<string, unknown> = {}) {
  return {
    id: 'c1', clientId: T, name: 'Abhyanga', brandCode: null, brandLabel: 'Abhyanga Snan',
    startMonth: NEXT, endMonth: LATER, states: [], subPrograms: [], images: {}, replaceSlot: 1, archivedAt: null,
    createdById: 'g1', updatedById: 'g1', createdAt: STAMP, updatedAt: STAMP, ...over,
  };
}

describe('VisibilityGuideService', () => {
  let db: ReturnType<typeof makeDb>;
  let tx: ReturnType<typeof makeDb>;
  let prisma: ReturnType<typeof makeDb> & { $transaction: jest.Mock };
  let tenant: { resolveVisibilityEnabled: jest.Mock; resolveVisibilityCaptureMode: jest.Mock };
  let settings: { getEffectiveSettings: jest.Mock };
  let media: { uploadMedia: jest.Mock };
  let svc: VisibilityGuideService;

  beforeEach(() => {
    db = makeDb();
    tx = makeDb();
    prisma = Object.assign(db, { $transaction: jest.fn((fn: (t: unknown) => unknown) => fn(tx)) });
    tenant = {
      resolveVisibilityEnabled: jest.fn().mockResolvedValue(true),
      resolveVisibilityCaptureMode: jest.fn().mockResolvedValue('PHOTO_APPROVAL'),
    };
    settings = { getEffectiveSettings: jest.fn().mockResolvedValue({ visibilityEnabled: true, visibilityConfig: { outletScope: ['SSS'], frequencyPerMonth: 1 } }) };
    media = { uploadMedia: jest.fn() };
    db.visibilityForm.findUnique.mockResolvedValue({ formSchema: FORM });
    tx.auditLog.create.mockResolvedValue({});
    svc = new VisibilityGuideService(prisma as never, tenant as never, settings as never, media as never);
  });

  // ── Gates ──────────────────────────────────────────────────────────────────
  describe('gates', () => {
    it.each(['MIS_USER', 'SALES_ASM', 'SALES_ISR', 'SALES_HO', 'PARTNER'])('%s → 403 on reads and writes', async (role) => {
      const u = { ...clientAdmin, role };
      await expect(svc.getOverview(u)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.createVersion(u, { validFromMonth: CUR })).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.setSettings(u, { enabled: true, expectedUpdatedAt: null })).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('GIFSY_STAFF assumed into the tenant (grant + visibility:write via PermissionGuard) can edit; audit marks gifsyAssumed', async () => {
      const staff: JwtPayload = { sub: 's1', role: 'GIFSY_STAFF', clientId: T, phone: '9', name: 'S', assumed: true, gifsyRoleId: 'r1' };
      tx.visibilityGuide.findUnique.mockResolvedValue(null);
      tx.visibilityGuide.create.mockResolvedValue({ id: 'g', clientId: T, enabled: true, updatedAt: STAMP });
      await expect(svc.setSettings(staff, { enabled: true, expectedUpdatedAt: null })).resolves.toMatchObject({ enabled: true });
      expect(tx.auditLog.create.mock.calls[0][0].data.metadata).toEqual({ clientId: T, role: 'GIFSY_STAFF', gifsyAssumed: true, month: CUR });
    });

    it('un-assumed GIFSY_STAFF (home tenant, visibility off) → 403', async () => {
      tenant.resolveVisibilityEnabled.mockImplementation((c: string) => Promise.resolve(c !== 'gifsy'));
      const staff = { sub: 's1', role: 'GIFSY_STAFF', clientId: 'gifsy', phone: '9', name: 'S' } as JwtPayload;
      await expect(svc.getOverview(staff)).rejects.toThrow('Visibility is not enabled');
    });

    it('visibility OFF → 403', async () => {
      tenant.resolveVisibilityEnabled.mockResolvedValue(false);
      await expect(svc.getOverview(clientAdmin)).rejects.toThrow('Visibility is not enabled');
    });

    it('AMOUNT_UPLOAD mode → 403', async () => {
      tenant.resolveVisibilityCaptureMode.mockResolvedValue('AMOUNT_UPLOAD');
      await expect(svc.getOverview(gifsy)).rejects.toThrow('photo-approval mode');
    });

    it('assumed Gifsy admin and client admin are both allowed (pinned to their clientId)', async () => {
      db.visibilityGuide.findUnique.mockResolvedValue(null);
      await expect(svc.getOverview(gifsy)).resolves.toMatchObject({ enabled: false, currentMonth: CUR });
      await expect(svc.getOverview(clientAdmin)).resolves.toMatchObject({ enabled: false });
      expect(db.visibilityGuideVersion.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { clientId: T } }));
    });
  });

  // ── Overview ───────────────────────────────────────────────────────────────
  it('overview: past version locked, current/future editable; campaign started flag; updater names', async () => {
    db.visibilityGuide.findUnique.mockResolvedValue({ id: 'g', clientId: T, enabled: true, updatedAt: STAMP });
    db.visibilityGuideVersion.findMany.mockResolvedValue([
      { id: 'a', validFromMonth: PREV, updatedAt: STAMP, updatedById: 'g1' },
      { id: 'b', validFromMonth: CUR, updatedAt: STAMP, updatedById: null },
      { id: 'c', validFromMonth: NEXT, updatedAt: STAMP, updatedById: 'g1' },
    ]);
    db.visibilityGuideCampaign.findMany.mockResolvedValue([campaignRow({ startMonth: CUR }), campaignRow({ id: 'c2' })]);
    db.user.findMany.mockResolvedValue([{ id: 'g1', name: 'Gifsy Ops' }]);
    const o = await svc.getOverview(clientAdmin);
    expect(o.enabled).toBe(true);
    expect(o.versions.map((v) => v.locked)).toEqual([true, false, false]);
    expect(o.versions[0].updatedByName).toBe('Gifsy Ops');
    expect(o.versions[1].updatedByName).toBeNull();
    expect(o.campaigns.map((c) => c.started)).toEqual([true, false]);
    expect(o.campaigns.map((c) => c.replaceSlot)).toEqual([1, 1]);
    expect(o.photoSlots).toBe(2); // versions without a grid → no rule → the cap
  });

  it('overview photoSlots (D5a): the largest rule photoCount over every version', async () => {
    db.visibilityGuide.findUnique.mockResolvedValue(null);
    const oneOnly = goodGrid({ programmeRules: [{ id: 'unnati', subProgram: 'Unnati', label: 'Unnati', posmType: 'WINDOW', photoCount: 1 }] });
    db.visibilityGuideVersion.findMany.mockResolvedValue([
      { id: 'a', validFromMonth: CUR, updatedAt: STAMP, updatedById: null, grid: oneOnly },
    ]);
    expect((await svc.getOverview(clientAdmin)).photoSlots).toBe(1);
    db.visibilityGuideVersion.findMany.mockResolvedValue([
      { id: 'a', validFromMonth: CUR, updatedAt: STAMP, updatedById: null, grid: oneOnly },
      { id: 'b', validFromMonth: NEXT, updatedAt: STAMP, updatedById: null, grid: goodGrid() },
    ]);
    expect((await svc.getOverview(clientAdmin)).photoSlots).toBe(2);
  });

  // ── Settings ───────────────────────────────────────────────────────────────
  describe('settings', () => {
    it('first switch-on creates the row + CREATE audit on the tx with metadata', async () => {
      tx.visibilityGuide.findUnique.mockResolvedValue(null);
      tx.visibilityGuide.create.mockResolvedValue({ id: 'g', clientId: T, enabled: true, updatedAt: STAMP });
      await svc.setSettings(gifsy, { enabled: true, expectedUpdatedAt: null });
      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'CREATE',
          entityType: 'VISIBILITY_GUIDE',
          entityId: 'g',
          actorId: 'g1',
          metadata: { clientId: T, role: 'GIFSY_ADMIN', gifsyAssumed: true, month: CUR },
        }),
      });
      expect(db.auditLog.create).not.toHaveBeenCalled();
    });

    it('expectedUpdatedAt missing → 400 (row or no row); bad date → 400', async () => {
      await expect(svc.setSettings(gifsy, { enabled: true } as never)).rejects.toThrow(/expectedUpdatedAt is required/);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      tx.visibilityGuide.findUnique.mockResolvedValue({ id: 'g', clientId: T, enabled: false, updatedAt: STAMP });
      await expect(svc.setSettings(gifsy, { enabled: true, expectedUpdatedAt: 'soon' })).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.visibilityGuide.updateMany).not.toHaveBeenCalled();
    });

    it('row exists but the editor sent null (it saw no row) → 409; no row but a stamp sent → 409', async () => {
      tx.visibilityGuide.findUnique.mockResolvedValueOnce({ id: 'g', clientId: T, enabled: false, updatedAt: STAMP });
      await expect(svc.setSettings(gifsy, { enabled: true, expectedUpdatedAt: null })).rejects.toThrow(GUIDE_CONFLICT_MESSAGE);
      tx.visibilityGuide.findUnique.mockResolvedValueOnce(null);
      await expect(svc.setSettings(gifsy, { enabled: true, expectedUpdatedAt: STAMP.toISOString() })).rejects.toThrow(GUIDE_CONFLICT_MESSAGE);
      expect(tx.visibilityGuide.update).not.toHaveBeenCalled();
      expect(tx.visibilityGuide.create).not.toHaveBeenCalled();
      expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it('owner decision: a client admin can never switch the guide on/off (403, nothing read or written) — not even create+enable before Gifsy', async () => {
      for (const enabled of [true, false]) {
        for (const expectedUpdatedAt of [null, STAMP.toISOString()]) {
          const err = await svc.setSettings(clientAdmin, { enabled, expectedUpdatedAt }).catch((e) => e);
          expect(err).toBeInstanceOf(ForbiddenException);
          expect(err.message).toBe(GUIDE_SWITCH_GIFSY_ONLY);
        }
      }
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.visibilityGuide.create).not.toHaveBeenCalled();
      expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it('stale expectedUpdatedAt → 409', async () => {
      tx.visibilityGuide.findUnique.mockResolvedValue({ id: 'g', clientId: T, enabled: false, updatedAt: STAMP });
      tx.visibilityGuide.updateMany.mockResolvedValue({ count: 0 });
      await expect(svc.setSettings(gifsy, { enabled: true, expectedUpdatedAt: '2025-01-01T00:00:00.000Z' }))
        .rejects.toThrow(GUIDE_CONFLICT_MESSAGE);
      expect(tx.visibilityGuide.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { clientId: T, updatedAt: new Date('2025-01-01T00:00:00.000Z') },
      }));
      expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it('switching off (Gifsy) records old/new in the audit', async () => {
      tx.visibilityGuide.findUnique.mockResolvedValue({ id: 'g', clientId: T, enabled: true, updatedAt: STAMP });
      tx.visibilityGuide.updateMany.mockResolvedValue({ count: 1 });
      tx.visibilityGuide.findUniqueOrThrow.mockResolvedValue({ id: 'g', clientId: T, enabled: false, updatedAt: STAMP });
      const r = await svc.setSettings(gifsy, { enabled: false, expectedUpdatedAt: STAMP.toISOString() });
      expect(r.enabled).toBe(false);
      expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
        action: 'UPDATE', oldValues: { enabled: true }, newValues: { enabled: false },
        metadata: { clientId: T, role: 'GIFSY_ADMIN', gifsyAssumed: true },
      });
    });
  });

  // ── Versions ───────────────────────────────────────────────────────────────
  describe('versions', () => {
    it('create: a past month → 400 (locked)', async () => {
      await expect(svc.createVersion(gifsy, { validFromMonth: PREV })).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.createVersion(gifsy, { validFromMonth: '2026-13' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('create: an existing month → 409', async () => {
      db.visibilityGuideVersion.findFirst.mockResolvedValue({ id: 'v0' });
      await expect(svc.createVersion(gifsy, { validFromMonth: CUR })).rejects.toBeInstanceOf(ConflictException);
    });

    it('create: copy from another client\'s version → 404 (lookup pinned to the caller\'s client)', async () => {
      db.visibilityGuideVersion.findFirst.mockResolvedValue(null);
      await expect(svc.createVersion(clientAdmin, { validFromMonth: NEXT, copyFromVersionId: 'other' }))
        .rejects.toBeInstanceOf(NotFoundException);
      expect(db.visibilityGuideVersion.findFirst).toHaveBeenCalledWith({ where: { id: 'other', clientId: T } });
    });

    it('create: copies the source grid, audits on the tx', async () => {
      db.visibilityGuideVersion.findFirst
        .mockResolvedValueOnce(versionRow()) // copy source
        .mockResolvedValueOnce(null); // no duplicate month
      tx.visibilityGuideVersion.create.mockImplementation(({ data }) => Promise.resolve({ ...versionRow(), ...data, id: 'v2' }));
      const v = await svc.createVersion(gifsy, { validFromMonth: NEXT, copyFromVersionId: 'v1' });
      expect(v).toMatchObject({ id: 'v2', validFromMonth: NEXT, locked: false });
      expect(tx.visibilityGuideVersion.create.mock.calls[0][0].data.grid).toEqual(goodGrid());
      expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
        entityType: 'VISIBILITY_GUIDE_VERSION', action: 'CREATE', entityId: 'v2', metadata: { month: NEXT },
      });
    });

    it('create: a fresh version starts with the default POSM types', async () => {
      db.visibilityGuideVersion.findFirst.mockResolvedValue(null);
      tx.visibilityGuideVersion.create.mockImplementation(({ data }) => Promise.resolve({ ...versionRow(), ...data }));
      const v = await svc.createVersion(gifsy, { validFromMonth: CUR });
      expect(v.grid).toEqual({
        brands: [], images: {}, programmeRules: [], stateRows: [],
        posmTypes: [{ code: 'WINDOW', label: 'Window' }, { code: 'SELF_TALKER', label: 'Self Talker' }],
      });
    });

    it('D-F2 create: THIS month with no copy source while a version exists → 400 (it would go live empty at once)', async () => {
      db.visibilityGuideVersion.count.mockResolvedValue(1);
      db.visibilityGuideVersion.findFirst.mockResolvedValue(null);
      const err = await svc.createVersion(clientAdmin, { validFromMonth: CUR }).catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toBe(GUIDE_CURRENT_MONTH_NEEDS_COPY);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      // A FUTURE month may still start empty (a draft); this month with a copy source is fine.
      tx.visibilityGuideVersion.create.mockImplementation(({ data }) => Promise.resolve({ ...versionRow(), ...data }));
      await expect(svc.createVersion(clientAdmin, { validFromMonth: NEXT })).resolves.toMatchObject({ validFromMonth: NEXT });
      db.visibilityGuideVersion.findFirst.mockReset();
      db.visibilityGuideVersion.findFirst.mockResolvedValueOnce(versionRow({ validFromMonth: PREV })).mockResolvedValueOnce(null);
      await expect(svc.createVersion(clientAdmin, { validFromMonth: CUR, copyFromVersionId: 'v1' })).resolves.toMatchObject({ validFromMonth: CUR });
    });

    it('D-F2 delete: a THIS-month version identical to the version before it (no edits) can be deleted; an edited one cannot', async () => {
      const prev = { id: 'v0', validFromMonth: PREV, grid: goodGrid() };
      // jsonb may hand keys back in another order — still identical.
      const reordered = JSON.parse(JSON.stringify(goodGrid(), Object.keys(goodGrid()).reverse().concat(
        'code', 'name', 'label', 'id', 'programName', 'subProgram', 'posmType', 'photoCount', 'zone', 'outletStates', 'priv', 'unnati', 'ADHO|SELF_TALKER',
      )));
      db.visibilityGuideVersion.findFirst.mockResolvedValueOnce(versionRow({ grid: reordered }));
      db.visibilityGuideVersion.findMany.mockResolvedValueOnce([prev]);
      tx.visibilityGuideVersion.deleteMany.mockResolvedValue({ count: 1 });
      await expect(svc.deleteVersion(gifsy, 'v1')).resolves.toEqual({ deleted: true, id: 'v1' });
      expect(db.visibilityGuideVersion.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { clientId: T, validFromMonth: { lt: CUR } },
      }));
      // Edited after the copy → refused (it is live and differs from what applied before).
      const edited = goodGrid({ brands: [{ code: 'ADHO', name: 'ADHO' }] });
      db.visibilityGuideVersion.findFirst.mockResolvedValueOnce(versionRow({ grid: edited }));
      db.visibilityGuideVersion.findMany.mockResolvedValueOnce([prev]);
      await expect(svc.deleteVersion(gifsy, 'v1')).rejects.toThrow(/already in use/);
      // The first-ever version, still empty → deletable (nothing changes for reps either way).
      db.visibilityGuideVersion.findFirst.mockResolvedValueOnce(versionRow({
        grid: { brands: [], images: {}, programmeRules: [], stateRows: [], posmTypes: [{ code: 'WINDOW', label: 'Window' }, { code: 'SELF_TALKER', label: 'Self Talker' }] },
      }));
      db.visibilityGuideVersion.findMany.mockResolvedValueOnce([]);
      await expect(svc.deleteVersion(gifsy, 'v1')).resolves.toEqual({ deleted: true, id: 'v1' });
      // A past version is never deletable.
      db.visibilityGuideVersion.findFirst.mockResolvedValueOnce(versionRow({ validFromMonth: PREV }));
      await expect(svc.deleteVersion(gifsy, 'v1')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('update: another client\'s id → 404', async () => {
      db.visibilityGuideVersion.findFirst.mockResolvedValue(null);
      await expect(svc.updateVersion(clientAdmin, 'x', { grid: goodGrid(), expectedUpdatedAt: STAMP.toISOString() }))
        .rejects.toBeInstanceOf(NotFoundException);
    });

    it('update: a past version is locked → 400', async () => {
      db.visibilityGuideVersion.findFirst.mockResolvedValue(versionRow({ validFromMonth: PREV }));
      await expect(svc.updateVersion(gifsy, 'v1', { grid: goodGrid(), expectedUpdatedAt: STAMP.toISOString() }))
        .rejects.toThrow(/locked/);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('update: validation uses the form\'s real photo field ids + the caller\'s guide folder', async () => {
      db.visibilityGuideVersion.findFirst.mockResolvedValue(versionRow());
      const bad = goodGrid({ slotFieldIds: ['p1', 'nope'], images: { 'ADHO|SELF_TALKER': FOREIGN_IMG } });
      const err = await svc.updateVersion(gifsy, 'v1', { grid: bad, expectedUpdatedAt: STAMP.toISOString() }).catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      // Through the REAL global filter: message → `error`, the list → `details.errors`.
      const json = jest.fn();
      const status = jest.fn(() => ({ json }));
      new AllExceptionsFilter().catch(err, { switchToHttp: () => ({ getResponse: () => ({ status }) }) } as never);
      expect(status).toHaveBeenCalledWith(400);
      const body = (json.mock.calls as unknown[][])[0][0] as { success: boolean; error: string; details: { errors: string[] } };
      expect(body.success).toBe(false);
      expect(body.error).toMatch(/^The guide has \d+ problem\(s\): /);
      expect(Object.keys(body)).toEqual(['success', 'error', 'details']);
      expect(body.details.errors).toEqual(expect.arrayContaining([
        expect.stringContaining('"nope" is not a photo field'),
        expect.stringContaining("uploaded to this client's guide"),
      ]));
    });

    it('update: duplicate state across rows → 400', async () => {
      db.visibilityGuideVersion.findFirst.mockResolvedValue(versionRow());
      const g = goodGrid();
      g.stateRows.push({ label: 'NCR', zone: 'North', outletStates: ['delhi'], brands: {} } as never);
      await expect(svc.updateVersion(gifsy, 'v1', { grid: g, expectedUpdatedAt: STAMP.toISOString() }))
        .rejects.toThrow(/only one row/);
    });

    it('update: stale expectedUpdatedAt → 409, no audit', async () => {
      db.visibilityGuideVersion.findFirst.mockResolvedValue(versionRow());
      tx.visibilityGuideVersion.updateMany.mockResolvedValue({ count: 0 });
      await expect(svc.updateVersion(gifsy, 'v1', { grid: goodGrid({ slotFieldIds: ['p1', 'p2'] }), expectedUpdatedAt: '2025-06-01T00:00:00.000Z' }))
        .rejects.toThrow(GUIDE_CONFLICT_MESSAGE);
      expect(tx.visibilityGuideVersion.updateMany.mock.calls[0][0].where).toEqual({
        id: 'v1', clientId: T, updatedAt: new Date('2025-06-01T00:00:00.000Z'),
      });
      expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it('update: a bad expectedUpdatedAt → 400', async () => {
      db.visibilityGuideVersion.findFirst.mockResolvedValue(versionRow());
      await expect(svc.updateVersion(gifsy, 'v1', { grid: goodGrid(), expectedUpdatedAt: 'yesterday' }))
        .rejects.toBeInstanceOf(BadRequestException);
    });

    it('update: success writes old/new grid audit on the tx and busts the cache', async () => {
      const g = goodGrid({ slotFieldIds: ['p1', 'p2'] });
      db.visibilityGuideVersion.findFirst.mockResolvedValue(versionRow());
      tx.visibilityGuideVersion.updateMany.mockResolvedValue({ count: 1 });
      tx.visibilityGuideVersion.findUniqueOrThrow.mockResolvedValue(versionRow({ grid: g }));
      const spy = jest.spyOn(svc, 'invalidate');
      const v = await svc.updateVersion(clientAdmin, 'v1', { grid: g, expectedUpdatedAt: STAMP.toISOString() });
      expect(v.grid).toEqual(g);
      expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
        action: 'UPDATE', entityType: 'VISIBILITY_GUIDE_VERSION', oldValues: { grid: goodGrid() }, newValues: { grid: g },
        metadata: { clientId: T, role: 'CLIENT_ADMIN', gifsyAssumed: false, month: CUR },
      });
      expect(spy).toHaveBeenCalledWith(T);
    });

    it('delete: current version → 400; future version → deleted + audited', async () => {
      db.visibilityGuideVersion.findFirst.mockResolvedValueOnce(versionRow());
      await expect(svc.deleteVersion(gifsy, 'v1')).rejects.toBeInstanceOf(BadRequestException);
      db.visibilityGuideVersion.findFirst.mockResolvedValueOnce(versionRow({ validFromMonth: NEXT }));
      tx.visibilityGuideVersion.deleteMany.mockResolvedValue({ count: 1 });
      await expect(svc.deleteVersion(gifsy, 'v1')).resolves.toEqual({ deleted: true, id: 'v1' });
      expect(tx.visibilityGuideVersion.deleteMany).toHaveBeenCalledWith({ where: { id: 'v1', clientId: T } });
      expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'DELETE', newValues: expect.anything() });
    });
  });

  // ── Campaigns ──────────────────────────────────────────────────────────────
  describe('campaigns', () => {
    const base = { name: 'Abhyanga', brandLabel: 'Abhyanga Snan', startMonth: NEXT, endMonth: LATER };

    it('create: start in a past month → 400; end before start → 400', async () => {
      await expect(svc.createCampaign(gifsy, { ...base, startMonth: PREV })).rejects.toThrow(/past months are locked/);
      await expect(svc.createCampaign(gifsy, { ...base, endMonth: CUR })).rejects.toThrow(/end month/);
    });

    it('create: an image outside the caller\'s guide folder / unknown POSM key → 400', async () => {
      await expect(svc.createCampaign(gifsy, { ...base, images: { WINDOW: FOREIGN_IMG } })).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.createCampaign(gifsy, { ...base, images: { BANNER: IMG } })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('create: trims + dedupes filters, audits on the tx', async () => {
      tx.visibilityGuideCampaign.create.mockImplementation(({ data }) => Promise.resolve({ ...campaignRow(), ...data }));
      const c = await svc.createCampaign(gifsy, { ...base, states: [' West  Bengal', 'west bengal', ''], images: { SELF_TALKER: IMG } });
      expect(c.states).toEqual(['West Bengal']);
      expect(c.images).toEqual({ SELF_TALKER: IMG });
      expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({ entityType: 'VISIBILITY_GUIDE_CAMPAIGN', action: 'CREATE' });
    });

    it('update: started campaign — changing anything but the end month → 400', async () => {
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(campaignRow({ startMonth: PREV }));
      await expect(svc.updateCampaign(gifsy, 'c1', { name: 'Other', expectedUpdatedAt: STAMP.toISOString() }))
        .rejects.toThrow(/only its end month/);
    });

    it('update: started campaign — same values resent + new endMonth >= current is allowed', async () => {
      const row = campaignRow({ startMonth: PREV });
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(row);
      tx.visibilityGuideCampaign.updateMany.mockResolvedValue({ count: 1 });
      tx.visibilityGuideCampaign.findUniqueOrThrow.mockResolvedValue({ ...row, endMonth: NEXT });
      const c = await svc.updateCampaign(gifsy, 'c1', {
        name: row.name, brandLabel: row.brandLabel, startMonth: PREV, states: [], subPrograms: [], images: {},
        endMonth: NEXT, expectedUpdatedAt: STAMP.toISOString(),
      });
      expect(c.endMonth).toBe(NEXT);
      expect(tx.visibilityGuideCampaign.updateMany.mock.calls[0][0].data).toEqual({ endMonth: NEXT, updatedById: 'g1' });
    });

    it('update: started campaign — endMonth in the past → 400', async () => {
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(campaignRow({ startMonth: PREV }));
      await expect(svc.updateCampaign(gifsy, 'c1', { endMonth: PREV, expectedUpdatedAt: STAMP.toISOString() }))
        .rejects.toThrow(/End now/);
    });

    it('update: an ended campaign is read-only', async () => {
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(campaignRow({ startMonth: shiftGuideMonth(CUR, -3), endMonth: PREV }));
      await expect(svc.updateCampaign(gifsy, 'c1', { endMonth: NEXT, expectedUpdatedAt: STAMP.toISOString() }))
        .rejects.toThrow(/past months are locked/);
    });

    it.each([
      ['started before this month', shiftGuideMonth(CUR, -2)],
      ['started this month', CUR],
    ])('End now (%s) → endMonth = current month (still shown this month, gone next month), never archived', async (_l, start) => {
      const row = campaignRow({ startMonth: start, endMonth: LATER });
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(row);
      tx.visibilityGuideCampaign.updateMany.mockResolvedValue({ count: 1 });
      tx.visibilityGuideCampaign.findUniqueOrThrow.mockResolvedValue({ ...row, endMonth: CUR });
      const c = await svc.updateCampaign(clientAdmin, 'c1', { endNow: true, expectedUpdatedAt: STAMP.toISOString() });
      expect(tx.visibilityGuideCampaign.updateMany.mock.calls[0][0].data).toEqual({ endMonth: CUR, updatedById: 'c1' });
      expect(c).toMatchObject({ startMonth: start, endMonth: CUR, archivedAt: null });
      expect(c.endMonth >= c.startMonth).toBe(true);
      expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
        action: 'UPDATE', newValues: expect.objectContaining({ endMonth: CUR, endNow: true }),
      });
    });

    it('End now keeps the campaign as an alternative for a capture THIS month, and drops it next month', async () => {
      const row = campaignRow({ startMonth: PREV, endMonth: CUR });
      db.visibilityGuide.findUnique.mockResolvedValue({ enabled: true });
      db.visibilityGuideVersion.findMany.mockResolvedValue([{ id: 'v1', validFromMonth: PREV, grid: goodGrid() }]);
      db.visibilityGuideCampaign.findMany.mockResolvedValue([row]);
      const outlet = { state: 'Delhi', programName: null, programCategory: 'Unnati' };
      const fields = [{ id: 'p1', label: 'Photo 1' }];
      const now = await svc.resolveForOutlet(T, outlet, CUR, fields);
      expect(now!.slots[0].alternatives.map((a) => a.campaignId)).toEqual(['c1']);
      const next = await svc.resolveForOutlet(T, outlet, NEXT, fields);
      expect(next!.slots[0].alternatives).toEqual([]);
    });

    it('End now on a not-started campaign → 400 (delete instead)', async () => {
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(campaignRow());
      await expect(svc.updateCampaign(gifsy, 'c1', { endNow: true, expectedUpdatedAt: STAMP.toISOString() }))
        .rejects.toThrow(/delete it/);
    });

    // ── D5a "Can replace" ──
    it('create: replaceSlot absent → Photo 1 (stored + audited); null → any photo', async () => {
      tx.visibilityGuideCampaign.create.mockImplementation(({ data }) => Promise.resolve({ ...campaignRow(), ...data }));
      const c = await svc.createCampaign(gifsy, { ...base });
      expect(tx.visibilityGuideCampaign.create.mock.calls[0][0].data.replaceSlot).toBe(1);
      expect(c.replaceSlot).toBe(1);
      expect(tx.auditLog.create.mock.calls[0][0].data.newValues).toMatchObject({ replaceSlot: 1 });
      const any = await svc.createCampaign(gifsy, { ...base, replaceSlot: null });
      expect(tx.visibilityGuideCampaign.create.mock.calls[1][0].data.replaceSlot).toBeNull();
      expect(any.replaceSlot).toBeNull();
    });

    it('create: replaceSlot beyond the guide\'s photo slots → 400 (plain words)', async () => {
      db.visibilityGuideVersion.findMany.mockResolvedValue([{ grid: goodGrid() }]); // max photoCount 2
      await expect(svc.createCampaign(gifsy, { ...base, replaceSlot: 3 })).rejects.toThrow('This guide has 2 photos');
      db.visibilityGuideVersion.findMany.mockResolvedValue([
        { grid: goodGrid({ programmeRules: [{ id: 'unnati', subProgram: 'Unnati', label: 'Unnati', posmType: 'WINDOW', photoCount: 1 }] }) },
      ]);
      await expect(svc.createCampaign(gifsy, { ...base, replaceSlot: 2 })).rejects.toThrow('This guide has 1 photo');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('update: a STARTED campaign may change replaceSlot (display only) — persisted, audited, cache busted', async () => {
      const row = campaignRow({ startMonth: PREV, replaceSlot: null });
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(row);
      db.visibilityGuideVersion.findMany.mockResolvedValue([{ grid: goodGrid() }]);
      tx.visibilityGuideCampaign.updateMany.mockResolvedValue({ count: 1 });
      tx.visibilityGuideCampaign.findUniqueOrThrow.mockResolvedValue({ ...row, replaceSlot: 1 });
      const invalidate = jest.spyOn(svc, 'invalidate');
      const c = await svc.updateCampaign(gifsy, 'c1', { replaceSlot: 1, expectedUpdatedAt: STAMP.toISOString() });
      expect(tx.visibilityGuideCampaign.updateMany.mock.calls[0][0].data).toEqual({ replaceSlot: 1, updatedById: 'g1' });
      expect(c.replaceSlot).toBe(1);
      expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
        action: 'UPDATE',
        oldValues: expect.objectContaining({ replaceSlot: null }),
        newValues: expect.objectContaining({ replaceSlot: 1 }),
      });
      expect(invalidate).toHaveBeenCalledWith(T);
    });

    it('update: a started campaign — replaceSlot + endMonth together; an invalid slot → 400', async () => {
      const row = campaignRow({ startMonth: PREV });
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(row);
      db.visibilityGuideVersion.findMany.mockResolvedValue([{ grid: goodGrid() }]);
      tx.visibilityGuideCampaign.updateMany.mockResolvedValue({ count: 1 });
      tx.visibilityGuideCampaign.findUniqueOrThrow.mockResolvedValue({ ...row, replaceSlot: 2, endMonth: NEXT });
      await svc.updateCampaign(gifsy, 'c1', { replaceSlot: 2, endMonth: NEXT, expectedUpdatedAt: STAMP.toISOString() });
      expect(tx.visibilityGuideCampaign.updateMany.mock.calls[0][0].data).toEqual({ endMonth: NEXT, replaceSlot: 2, updatedById: 'g1' });
      await expect(svc.updateCampaign(gifsy, 'c1', { replaceSlot: 5, expectedUpdatedAt: STAMP.toISOString() }))
        .rejects.toThrow('This guide has 2 photos');
    });

    it('update: End now + a replaceSlot change in ONE request → both saved', async () => {
      const row = campaignRow({ startMonth: PREV, endMonth: LATER, replaceSlot: null });
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(row);
      db.visibilityGuideVersion.findMany.mockResolvedValue([{ grid: goodGrid() }]);
      tx.visibilityGuideCampaign.updateMany.mockResolvedValue({ count: 1 });
      tx.visibilityGuideCampaign.findUniqueOrThrow.mockResolvedValue({ ...row, endMonth: CUR, replaceSlot: 1 });
      const c = await svc.updateCampaign(gifsy, 'c1', { endNow: true, replaceSlot: 1, expectedUpdatedAt: STAMP.toISOString() });
      expect(tx.visibilityGuideCampaign.updateMany.mock.calls[0][0].data).toEqual({ endMonth: CUR, replaceSlot: 1, updatedById: 'g1' });
      expect(c).toMatchObject({ endMonth: CUR, replaceSlot: 1 });
    });

    it('update (audit r2 #11): End now + a change to a locked field → the same "tried to change" 400, nothing written', async () => {
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(campaignRow({ startMonth: PREV, endMonth: LATER }));
      await expect(svc.updateCampaign(gifsy, 'c1', { endNow: true, name: 'Renamed', expectedUpdatedAt: STAMP.toISOString() }))
        .rejects.toThrow('This campaign has started — only its end month and the photo it can replace can change (tried to change: name).');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('update: replaceSlot unchanged is not re-validated (kept even if the guide later shrank)', async () => {
      const row = campaignRow({ startMonth: PREV, replaceSlot: 2 });
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(row);
      tx.visibilityGuideCampaign.updateMany.mockResolvedValue({ count: 1 });
      tx.visibilityGuideCampaign.findUniqueOrThrow.mockResolvedValue({ ...row, endMonth: NEXT });
      await svc.updateCampaign(gifsy, 'c1', { replaceSlot: 2, endMonth: NEXT, expectedUpdatedAt: STAMP.toISOString() });
      expect(db.visibilityGuideVersion.findMany).not.toHaveBeenCalled();
      expect(tx.visibilityGuideCampaign.updateMany.mock.calls[0][0].data).toEqual({ endMonth: NEXT, updatedById: 'g1' });
    });

    it('update: not started — replaceSlot change rides with the full edit', async () => {
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(campaignRow());
      tx.visibilityGuideCampaign.updateMany.mockResolvedValue({ count: 1 });
      tx.visibilityGuideCampaign.findUniqueOrThrow.mockResolvedValue(campaignRow({ replaceSlot: null }));
      await svc.updateCampaign(gifsy, 'c1', { replaceSlot: null, expectedUpdatedAt: STAMP.toISOString() });
      expect(tx.visibilityGuideCampaign.updateMany.mock.calls[0][0].data).toMatchObject({ replaceSlot: null, name: 'Abhyanga' });
    });

    it('resolveForOutlet: the stored replaceSlot reaches the resolver (Photo 1 only on a 2-photo outlet)', async () => {
      db.visibilityGuide.findUnique.mockResolvedValue({ enabled: true });
      db.visibilityGuideVersion.findMany.mockResolvedValue([{ id: 'v1', validFromMonth: PREV, grid: goodGrid() }]);
      db.visibilityGuideCampaign.findMany.mockResolvedValue([campaignRow({ startMonth: PREV, endMonth: CUR, replaceSlot: 1 })]);
      const r = await svc.resolveForOutlet(T, { state: 'Delhi', programName: 'SAMT', programCategory: 'Privilege' }, CUR,
        [{ id: 'p1', label: 'Photo 1' }, { id: 'p2', label: 'Photo 2' }]);
      expect(r!.slots.map((s) => s.alternatives.map((a) => a.campaignId))).toEqual([['c1'], []]);
    });

    it('update: not started — full edit; stale → 409', async () => {
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(campaignRow());
      tx.visibilityGuideCampaign.updateMany.mockResolvedValue({ count: 0 });
      await expect(svc.updateCampaign(gifsy, 'c1', { name: 'New', expectedUpdatedAt: STAMP.toISOString() }))
        .rejects.toBeInstanceOf(ConflictException);
      expect(tx.visibilityGuideCampaign.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: 'c1', clientId: T, updatedAt: STAMP, archivedAt: null },
        data: { name: 'New', startMonth: NEXT, endMonth: LATER },
      });
    });

    it('update / delete: another client\'s campaign → 404', async () => {
      db.visibilityGuideCampaign.findFirst.mockResolvedValue(null);
      await expect(svc.updateCampaign(gifsy, 'x', { expectedUpdatedAt: STAMP.toISOString() })).rejects.toBeInstanceOf(NotFoundException);
      await expect(svc.deleteCampaign(gifsy, 'x')).rejects.toBeInstanceOf(NotFoundException);
      expect(db.visibilityGuideCampaign.findFirst).toHaveBeenCalledWith({ where: { id: 'x', clientId: T } });
    });

    it('delete: only before start', async () => {
      db.visibilityGuideCampaign.findFirst.mockResolvedValueOnce(campaignRow({ startMonth: CUR }));
      await expect(svc.deleteCampaign(gifsy, 'c1')).rejects.toThrow(/End now/);
      db.visibilityGuideCampaign.findFirst.mockResolvedValueOnce(campaignRow());
      tx.visibilityGuideCampaign.deleteMany.mockResolvedValue({ count: 1 });
      await expect(svc.deleteCampaign(gifsy, 'c1')).resolves.toEqual({ deleted: true, id: 'c1' });
      expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: 'DELETE', entityType: 'VISIBILITY_GUIDE_CAMPAIGN' });
    });
  });

  // ── Read path + cache ──────────────────────────────────────────────────────
  describe('resolveForOutlet + cache', () => {
    const outlet = { state: 'Delhi', programName: 'SAMT', programCategory: 'Privilege' };
    const fields = [{ id: 'p1', label: 'Photo 1' }, { id: 'p2', label: 'Photo 2' }];

    it('no guide row / disabled → null (no guide key)', async () => {
      db.visibilityGuide.findUnique.mockResolvedValue(null);
      await expect(svc.resolveForOutlet(T, outlet, CUR, fields)).resolves.toBeNull();
      svc.invalidate(T);
      db.visibilityGuide.findUnique.mockResolvedValue({ enabled: false });
      await expect(svc.resolveForOutlet(T, outlet, CUR, fields)).resolves.toBeNull();
      expect(db.visibilityGuideVersion.findMany).not.toHaveBeenCalled();
    });

    it('enabled → resolver output; cached 60 s; busted by invalidate', async () => {
      db.visibilityGuide.findUnique.mockResolvedValue({ enabled: true });
      db.visibilityGuideVersion.findMany.mockResolvedValue([{ id: 'v1', validFromMonth: CUR, grid: goodGrid() }]);
      const r = await svc.resolveForOutlet(T, outlet, CUR, fields);
      expect(r).toMatchObject({ status: 'OK', versionId: 'v1', posmType: 'SELF_TALKER' });
      expect(r!.slots.map((s) => [s.fieldId, s.expected.brandName, s.expected.imageKey])).toEqual([
        ['p1', 'ADHO', IMG], ['p2', 'CNO Blue', null],
      ]);
      await svc.resolveForOutlet(T, outlet, CUR, fields);
      expect(db.visibilityGuide.findUnique).toHaveBeenCalledTimes(1);
      svc.invalidate(T);
      await svc.resolveForOutlet(T, outlet, CUR, fields);
      expect(db.visibilityGuide.findUnique).toHaveBeenCalledTimes(2);
    });

    it('cache expires after the TTL', async () => {
      db.visibilityGuide.findUnique.mockResolvedValue({ enabled: true });
      const now = jest.spyOn(Date, 'now');
      now.mockReturnValue(1_000_000);
      await svc.isGuideEnabled(T);
      now.mockReturnValue(1_000_000 + GUIDE_CACHE_TTL_MS - 1);
      await svc.isGuideEnabled(T);
      expect(db.visibilityGuide.findUnique).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_000_000 + GUIDE_CACHE_TTL_MS);
      await svc.isGuideEnabled(T);
      expect(db.visibilityGuide.findUnique).toHaveBeenCalledTimes(2);
      now.mockRestore();
    });

    it('a load racing a write is NOT cached (generation bumped mid-load) — the next read reloads', async () => {
      let release!: (v: unknown) => void;
      db.visibilityGuide.findUnique.mockImplementationOnce(() => new Promise((r) => { release = r; }));
      const pending = svc.getActiveGuide(T);
      await new Promise((r) => setImmediate(r)); // let the load reach the guide-row read
      svc.invalidate(T); // a write commits while the read is in flight
      release({ enabled: false }); // the read saw the pre-write state
      await expect(pending).resolves.toBeNull();
      db.visibilityGuide.findUnique.mockResolvedValue({ enabled: true });
      await expect(svc.isGuideEnabled(T)).resolves.toBe(true); // reloaded, not the stale null
      expect(db.visibilityGuide.findUnique).toHaveBeenCalledTimes(2);
      await svc.isGuideEnabled(T); // the clean load IS cached
      expect(db.visibilityGuide.findUnique).toHaveBeenCalledTimes(2);
    });

    it('D-F3: a tenant with visibility OFF (Deoleo) or not in photo-approval mode → null with NO guide-table query', async () => {
      settings.getEffectiveSettings.mockResolvedValue({ visibilityEnabled: false, visibilityConfig: {} });
      await expect(svc.isGuideEnabled('deoleo')).resolves.toBe(false);
      await expect(svc.resolveForOutlet('deoleo', outlet, CUR, fields)).resolves.toBeNull();
      settings.getEffectiveSettings.mockResolvedValue({ visibilityEnabled: true, visibilityConfig: {} });
      tenant.resolveVisibilityCaptureMode.mockResolvedValue('AMOUNT_UPLOAD');
      await expect(svc.isGuideEnabled('amount-client')).resolves.toBe(false);
      expect(db.visibilityGuide.findUnique).not.toHaveBeenCalled();
      expect(db.visibilityGuideVersion.findMany).not.toHaveBeenCalled();
      expect(db.visibilityGuideCampaign.findMany).not.toHaveBeenCalled();
    });

    it('cache is per client', async () => {
      db.visibilityGuide.findUnique.mockImplementation(({ where }) => Promise.resolve(where.clientId === T ? { enabled: true } : null));
      expect(await svc.isGuideEnabled(T)).toBe(true);
      expect(await svc.isGuideEnabled('t2')).toBe(false);
    });
  });

  // ── Outlet values ──────────────────────────────────────────────────────────
  it('outlet values: in-scope counts, unmapped states (normalised match), missing counts', async () => {
    db.visibilityGuideVersion.findFirst.mockResolvedValue(versionRow());
    db.outlet.groupBy.mockResolvedValue([
      { state: 'Delhi', programName: 'SAMT', programCategory: 'Privilege', _count: { _all: 5 } },
      { state: ' delhi ', programName: 'Unnati', programCategory: 'Unnati', _count: { _all: 1 } },
      { state: 'West Bengal', programName: 'TOT', programCategory: 'TOT', _count: { _all: 3 } },
      { state: null, programName: 'SAMT', programCategory: null, _count: { _all: 2 } },
    ]);
    const r = await svc.getOutletValues(gifsy, 'v1');
    expect(db.visibilityGuideVersion.findFirst).toHaveBeenCalledWith({ where: { id: 'v1', clientId: T } });
    expect(db.outlet.groupBy.mock.calls[0][0].where).toMatchObject({ clientId: T, deletedAt: null, isActive: true });
    expect(r.states).toEqual([{ value: 'Delhi', outlets: 5 }, { value: 'West Bengal', outlets: 3 }, { value: 'delhi', outlets: 1 }]);
    expect(r.unmappedStates).toEqual([{ value: 'West Bengal', outlets: 3 }]);
    expect(r.programmes).toEqual([{ value: 'SAMT', outlets: 7 }, { value: 'TOT', outlets: 3 }, { value: 'Unnati', outlets: 1 }]);
    expect(r.missing).toEqual({ state: 2, subProgramme: 2 });
  });

  it('outlet values: no version for this month → every state unmapped', async () => {
    db.visibilityGuideVersion.findMany.mockResolvedValue([{ id: 'v9', validFromMonth: NEXT, grid: goodGrid() }]);
    db.outlet.groupBy.mockResolvedValue([{ state: 'Delhi', programName: null, programCategory: 'Unnati', _count: { _all: 4 } }]);
    const r = await svc.getOutletValues(gifsy);
    expect(r.versionId).toBeNull();
    expect(r.unmappedStates).toEqual([{ value: 'Delhi', outlets: 4 }]);
  });

  // ── Preview ────────────────────────────────────────────────────────────────
  describe('preview', () => {
    beforeEach(() => {
      db.visibilityGuide.findUnique.mockResolvedValue({ enabled: false });
      db.visibilityGuideVersion.findMany.mockResolvedValue([{ id: 'v1', validFromMonth: CUR, grid: goodGrid() }]);
    });

    it('by values — works while the guide is disabled; photo fields follow the form for the sub-programme', async () => {
      const r = await svc.preview(gifsy, { state: 'Delhi', programName: 'SAMT', subProgram: 'Privilege' });
      expect(r.guideEnabled).toBe(false);
      expect(r.photoFields.map((f) => f.id)).toEqual(['p1', 'p2']);
      expect(r.resolution.status).toBe('OK');
      expect(r.resolution.warnings).toEqual([]);
      const elite = await svc.preview(gifsy, { state: 'Delhi', subProgram: 'Unnati' });
      expect(elite.photoFields.map((f) => f.id)).toEqual(['p1']);
      expect(elite.resolution.slots[0].expected.brandName).toBe('ADHO');
    });

    it('by outlet code — pinned to the caller\'s client; unknown → 404', async () => {
      db.outlet.findFirst.mockResolvedValue(null);
      await expect(svc.preview(clientAdmin, { outletCode: 'X1' })).rejects.toBeInstanceOf(NotFoundException);
      expect(db.outlet.findFirst.mock.calls[0][0].where).toEqual({ clientId: T, outletCode: 'X1', deletedAt: null });
    });

    it('by outlet code — returns the live outlet values + inScope', async () => {
      db.outlet.findFirst.mockResolvedValue({ id: 'o1', outletCode: 'A1', name: 'Shop', state: 'Goa', programName: 'SAMT', programCategory: 'Elite' });
      db.outlet.count.mockResolvedValue(1);
      const r = await svc.preview(clientAdmin, { outletCode: 'A1', month: CUR });
      expect(r.outlet).toMatchObject({ outletCode: 'A1', inScope: true });
      expect(r.resolution).toMatchObject({ status: 'STATE_NOT_IN_GUIDE', message: 'No guide yet for Goa / SAMT Elite' });
    });

    it('nothing to test / bad month → 400', async () => {
      await expect(svc.preview(gifsy, {})).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.preview(gifsy, { state: 'Delhi', month: 'Dec' })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ── History ────────────────────────────────────────────────────────────────
  it('history: only this client\'s guide audit rows (metadata.clientId), paged', async () => {
    db.auditLog.findMany.mockResolvedValue([{
      id: 'a1', createdAt: STAMP, entityType: 'VISIBILITY_GUIDE_VERSION', entityId: 'v1', action: 'UPDATE',
      actor: { name: 'Ops' }, metadata: { clientId: T, role: 'GIFSY_ADMIN', gifsyAssumed: true, month: CUR },
      oldValues: { a: 1 }, newValues: { a: 2 },
    }]);
    db.auditLog.count.mockResolvedValue(51);
    const h = await svc.history(clientAdmin, 2);
    const where = db.auditLog.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      entityType: { in: ['VISIBILITY_GUIDE', 'VISIBILITY_GUIDE_VERSION', 'VISIBILITY_GUIDE_CAMPAIGN', 'VISIBILITY_GUIDE_IMAGE'] },
      metadata: { path: ['clientId'], equals: T },
    });
    expect(db.auditLog.findMany.mock.calls[0][0]).toMatchObject({ skip: 50, take: 50 });
    expect(h).toMatchObject({ page: 2, total: 51 });
    expect(h.rows[0]).toMatchObject({ actorName: 'Ops', role: 'GIFSY_ADMIN', gifsyAssumed: true, month: CUR, oldValue: { a: 1 } });
  });

  // ── Media ──────────────────────────────────────────────────────────────────
  it('upload: stores into the guide folder and audits VISIBILITY_GUIDE_IMAGE', async () => {
    media.uploadMedia.mockResolvedValue({ key: IMG, fileUrl: 'u', mimeType: 'image/jpeg', fileSizeBytes: 10 });
    const file = { originalname: 'a.jpg' } as Express.Multer.File;
    const r = await svc.uploadImage(clientAdmin, file);
    expect(media.uploadMedia).toHaveBeenCalledWith(clientAdmin, file, { folder: 'guide' });
    expect(r).toEqual({ key: IMG, mimeType: 'image/jpeg', fileSizeBytes: 10 });
    expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({ entityType: 'VISIBILITY_GUIDE_IMAGE', entityId: IMG, action: 'CREATE' });
  });

  it('upload: MIS user → 403 before storage is touched', async () => {
    await expect(svc.uploadImage({ ...clientAdmin, role: 'MIS_USER' }, {} as Express.Multer.File)).rejects.toBeInstanceOf(ForbiddenException);
    expect(media.uploadMedia).not.toHaveBeenCalled();
  });
});

// ── VisibilityMediaService folder:'guide' ────────────────────────────────────
describe('VisibilityMediaService — guide folder', () => {
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const PDF = Buffer.from('%PDF-1.4 xxxxxxxx');
  const storage = {
    generateKey: jest.fn((folder: string, name: string) => `${folder}/${CUR}/uuid-${name.replace(/\.[^.]+$/, '')}${name.slice(name.lastIndexOf('.'))}`),
    uploadFile: jest.fn().mockResolvedValue('url'),
  };
  const svc = new VisibilityMediaService(storage as never);
  const user = { sub: 'u1', role: 'CLIENT_ADMIN', clientId: T } as JwtPayload;

  beforeEach(() => jest.clearAllMocks());

  it('key = visibility-media/<client>/guide/…, name from the sniffed type (not the client file name)', async () => {
    const r = await svc.uploadMedia(user, { buffer: JPEG, size: JPEG.length, originalname: '../evil name.php' } as Express.Multer.File, { folder: 'guide' });
    expect(storage.generateKey).toHaveBeenCalledWith(`visibility-media/${T}/guide`, 'guide.jpg');
    expect(r.key.startsWith(`visibility-media/${T}/guide/`)).toBe(true);
    expect(r.mimeType).toBe('image/jpeg');
  });

  it('PDF / unknown bytes / > 5 MB → 400', async () => {
    await expect(svc.uploadMedia(user, { buffer: PDF, size: PDF.length } as Express.Multer.File, { folder: 'guide' }))
      .rejects.toBeInstanceOf(BadRequestException);
    const junk = Buffer.from('hello world!!');
    await expect(svc.uploadMedia(user, { buffer: junk, size: junk.length } as Express.Multer.File, { folder: 'guide' }))
      .rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.uploadMedia(user, { buffer: JPEG, size: 5 * 1024 * 1024 + 1 } as Express.Multer.File, { folder: 'guide' }))
      .rejects.toThrow(/max 5 MB/);
    expect(storage.uploadFile).not.toHaveBeenCalled();
  });

  it('without the option the key shape is unchanged', async () => {
    await svc.uploadMedia(user, { buffer: JPEG, size: JPEG.length, originalname: 'shelf.jpg' } as Express.Multer.File);
    expect(storage.generateKey).toHaveBeenCalledWith(`visibility-media/${T}`, 'shelf.jpg');
  });
});

// ── Tenant wipe ──────────────────────────────────────────────────────────────
describe('wipe-tenant-data — visibility guide tables', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'prisma', 'wipe-tenant-data.ts'), 'utf8');
  it.each(['VisibilityGuideCampaign', 'VisibilityGuideVersion', 'VisibilityGuide'])('wipes %s by clientId', (model) => {
    expect(src).toContain(`model: '${model}'`);
    const delegateName = model.charAt(0).toLowerCase() + model.slice(1);
    const step = src.slice(src.indexOf(`model: '${model}'`));
    const del = step.slice(step.indexOf('del:'), step.indexOf('.then('));
    expect(del.replace(/\s+/g, ' ')).toContain(`tx.${delegateName} .deleteMany({ where: { clientId: In } })`);
  });
});
