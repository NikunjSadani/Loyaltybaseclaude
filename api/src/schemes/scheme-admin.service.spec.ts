/**
 * Unit tests for scheme-admin.service.ts (Wave-0 scheme data-collection authoring).
 *
 * Covers: create (DRAFT default / explicit ACTIVE / inert reward columns / date
 * guard), edit-in-place, status transition, enrollment-form versioning (bump +
 * append snapshot), audience snapshot materialization + chunking, and tenant/404
 * scoping. Prisma is fully mocked.
 *
 * Run: npx jest src/schemes/scheme-admin.service.spec.ts
 */

import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { SchemeAdminService } from './scheme-admin.service';
import { PrismaService } from '../prisma/prisma.service';
import { Msg91Service } from '../notifications/msg91.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import * as XLSX from 'xlsx';
import { StreamableFile } from '@nestjs/common';

const mockPrisma = {
  scheme: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  schemeEnrollmentForm: { findUnique: jest.fn(), upsert: jest.fn() },
  schemeEnrollmentFormVersion: { create: jest.fn() },
  schemeOutlet: {
    createMany: jest.fn(),
    upsert: jest.fn(),
    updateMany: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
  },
  schemeEnrollment: { count: jest.fn() },
  clientDomain: { findMany: jest.fn() },
  outlet: { findMany: jest.fn() },
  salesUser: { findMany: jest.fn() },
  // $transaction handles BOTH the callback form (form versioning) and the
  // array form (chunked persistence).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $transaction: jest.fn((arg: any) =>
    Array.isArray(arg) ? Promise.all(arg) : arg(mockPrisma),
  ),
};

// Msg91Service is injected by SchemeAdminService (testWhatsappConfirm). Mock the two
// methods the service touches; isWhatsappConfigured defaults to true (configured) and
// is overridden per-test to exercise the dormant path.
const mockMsg91 = {
  isWhatsappConfigured: jest.fn(() => true),
  sendWhatsappTemplate: jest.fn(),
};

const user: JwtPayload = {
  sub: 'u1',
  role: 'GIFSY_ADMIN',
  clientId: 't1',
  phone: '9000000000',
  name: 'Admin',
};

const activeScheme = {
  id: 's1',
  clientId: 't1',
  deletedAt: null,
  startDate: new Date('2026-08-01'),
  endDate: new Date('2026-08-31'),
};

describe('SchemeAdminService', () => {
  let service: SchemeAdminService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockMsg91.isWhatsappConfigured.mockReturnValue(true);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SchemeAdminService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: Msg91Service, useValue: mockMsg91 },
      ],
    }).compile();
    service = module.get(SchemeAdminService);
  });

  // ── create ────────────────────────────────────────────────────────────────
  describe('create', () => {
    it('defaults status to DRAFT and writes inert reward columns', async () => {
      mockPrisma.scheme.create.mockResolvedValue({ id: 's1' });
      await service.create(user, {
        code: 'SCH1',
        name: 'Scheme One',
        startDate: '2026-08-01',
        endDate: '2026-08-31',
      });
      const data = mockPrisma.scheme.create.mock.calls[0][0].data;
      expect(data.status).toBe('DRAFT');
      expect(data.schemeType).toBe('PURCHASE_INCENTIVE');
      expect(data.rewardType).toBe('POINTS');
      expect(data.clientId).toBe('t1');
      expect(data.createdByUserId).toBe('u1');
    });

    it('rejects create-as-ACTIVE — a new scheme has no audience/form yet (H3)', async () => {
      await expect(
        service.create(user, {
          code: 'SCH1',
          name: 'Scheme One',
          startDate: '2026-08-01',
          endDate: '2026-08-31',
          status: 'ACTIVE',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.scheme.create).not.toHaveBeenCalled();
    });

    it('rejects endDate <= startDate', async () => {
      await expect(
        service.create(user, {
          code: 'SCH1',
          name: 'Scheme One',
          startDate: '2026-08-31',
          endDate: '2026-08-01',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.scheme.create).not.toHaveBeenCalled();
    });
  });

  // ── update ──────────────────────────────────────────────────────────────────
  describe('update', () => {
    it('edits in place (single update, no create) with only provided fields', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.scheme.update.mockResolvedValue({ id: 's1', name: 'New' });
      await service.update(user, 's1', { name: 'New' });
      expect(mockPrisma.scheme.create).not.toHaveBeenCalled();
      const call = mockPrisma.scheme.update.mock.calls[0][0];
      expect(call.where).toEqual({ id: 's1' });
      expect(call.data).toEqual({ name: 'New' });
    });

    it('404s a cross-tenant / deleted scheme', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(null);
      await expect(service.update(user, 'sX', { name: 'x' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('validates the effective date order against the existing start', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      await expect(
        service.update(user, 's1', { endDate: '2026-07-01' }), // before existing start
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ── setStatus ───────────────────────────────────────────────────────────────
  describe('setStatus', () => {
    it('updates to a valid status', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.scheme.update.mockResolvedValue({ id: 's1', status: 'PAUSED' });
      await service.setStatus(user, 's1', { status: 'PAUSED' as never });
      expect(mockPrisma.scheme.update.mock.calls[0][0].data).toEqual({ status: 'PAUSED' });
    });
  });

  // ── testWhatsappConfirm (fire a test for the SAVED config) ───────────────────
  describe('testWhatsappConfirm', () => {
    const enabledScheme = {
      ...activeScheme,
      name: 'Scheme One',
      metadata: {
        whatsappConfirm: {
          enabled: true,
          templateName: 'scheme_confirm',
          recipient: { source: 'PARTNER_PHONE' },
          variables: [{ token: 'OWNER_NAME' }, { token: 'FORM_FIELD', formFieldId: 'f1' }],
        },
      },
    };

    it('enabled config + provided bodyValues → sends and returns ok/requestId/masked', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(enabledScheme);
      mockMsg91.sendWhatsappTemplate.mockResolvedValue({ requestId: 'req_123' });

      const res = await service.testWhatsappConfirm(user, 's1', {
        phone: '+91 98765-43210', // → last 10 = 9876543210
        bodyValues: ['Owner', 'FieldVal'],
      });

      expect(mockMsg91.sendWhatsappTemplate).toHaveBeenCalledWith(
        '9876543210',
        'scheme_confirm',
        ['Owner', 'FieldVal'],
      );
      expect(res).toEqual({ ok: true, requestId: 'req_123', sentToMasked: '••••3210' });
    });

    it('generates per-token samples when bodyValues omitted', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(enabledScheme);
      mockMsg91.sendWhatsappTemplate.mockResolvedValue({ requestId: null });

      await service.testWhatsappConfirm(user, 's1', { phone: '9876543210' });

      const [, tmpl, values] = mockMsg91.sendWhatsappTemplate.mock.calls[0];
      expect(tmpl).toBe('scheme_confirm');
      // OWNER_NAME sample + FORM_FIELD sample, in config order.
      expect(values).toEqual(['Ramesh Kumar', 'Sample value']);
    });

    it('not-enabled config → BadRequestException, no send', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue({
        ...activeScheme,
        name: 'S',
        metadata: { whatsappConfirm: { enabled: false, templateName: 't', recipient: { source: 'PARTNER_PHONE' }, variables: [] } },
      });
      await expect(
        service.testWhatsappConfirm(user, 's1', { phone: '9876543210' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockMsg91.sendWhatsappTemplate).not.toHaveBeenCalled();
    });

    it('bodyValues length mismatch → BadRequestException, no send', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(enabledScheme); // 2 configured variables
      await expect(
        service.testWhatsappConfirm(user, 's1', { phone: '9876543210', bodyValues: ['only-one'] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockMsg91.sendWhatsappTemplate).not.toHaveBeenCalled();
    });

    it('blank/whitespace-only provided value → BadRequestException, no send', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(enabledScheme); // 2 configured variables
      await expect(
        service.testWhatsappConfirm(user, 's1', { phone: '9876543210', bodyValues: ['ok', '   '] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockMsg91.sendWhatsappTemplate).not.toHaveBeenCalled();
    });

    it('bad phone (fewer than 10 digits) → BadRequestException, no send', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(enabledScheme);
      await expect(
        service.testWhatsappConfirm(user, 's1', { phone: '12345', bodyValues: ['a', 'b'] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockMsg91.sendWhatsappTemplate).not.toHaveBeenCalled();
    });

    it('channel not configured → { ok:false, dormant:true } and NO send', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(enabledScheme);
      mockMsg91.isWhatsappConfigured.mockReturnValue(false);

      const res = await service.testWhatsappConfirm(user, 's1', { phone: '9876543210', bodyValues: ['a', 'b'] });

      expect(res).toMatchObject({ ok: false, dormant: true });
      expect(mockMsg91.sendWhatsappTemplate).not.toHaveBeenCalled();
    });

    it('msg91 throws → { ok:false, message } (send outcome is a 200 result, not a throw)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(enabledScheme);
      mockMsg91.sendWhatsappTemplate.mockRejectedValue(new Error('MSG91 down'));

      const res = await service.testWhatsappConfirm(user, 's1', { phone: '9876543210', bodyValues: ['a', 'b'] });

      expect(res).toEqual({ ok: false, message: 'MSG91 down' });
    });

    it('404s a cross-tenant / deleted scheme (no send)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(null);
      await expect(
        service.testWhatsappConfirm(user, 'sX', { phone: '9876543210' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mockMsg91.sendWhatsappTemplate).not.toHaveBeenCalled();
    });
  });

  // ── whatsappConfirm persistence (metadata.whatsappConfirm) ───────────────────
  describe('whatsappConfirm persistence', () => {
    it('create: normalizes whatsappConfirm into metadata.whatsappConfirm alongside other metadata keys', async () => {
      mockPrisma.scheme.create.mockResolvedValue({ id: 's1' });
      await service.create(user, {
        code: 'SCH1',
        name: 'Scheme One',
        startDate: '2026-08-01',
        endDate: '2026-08-31',
        metadata: { foo: 'bar' },
        // enabled:false here — this test asserts NORMALIZATION (trim + drop/keep formFieldId),
        // which runs regardless of enabled. An ENABLED config referencing a FORM_FIELD is
        // (correctly) rejected on create because no enrollment form exists yet — covered by the
        // dedicated cross-check test below.
        whatsappConfirm: {
          enabled: false,
          templateName: '  scheme_confirm  ',
          recipient: { source: 'PARTNER_PHONE', formFieldId: 'ignored' },
          variables: [{ token: 'OWNER_NAME' }, { token: 'FORM_FIELD', formFieldId: 'f1' }],
        } as Record<string, unknown>,
      });
      const data = mockPrisma.scheme.create.mock.calls[0][0].data;
      expect(data.metadata).toEqual({
        foo: 'bar',
        whatsappConfirm: {
          enabled: false,
          templateName: 'scheme_confirm', // trimmed
          recipient: { source: 'PARTNER_PHONE' }, // FORM_FIELD id dropped for PARTNER_PHONE
          variables: [{ token: 'OWNER_NAME' }, { token: 'FORM_FIELD', formFieldId: 'f1' }],
        },
      });
    });

    it('update: merges whatsappConfirm over existing metadata, preserving other keys', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue({
        ...activeScheme,
        metadata: { keepMe: 1, whatsappConfirm: { enabled: false } },
      });
      mockPrisma.scheme.update.mockResolvedValue({ id: 's1' });
      // The enabled config references form field 'fPhone' → the cross-check loads the saved form,
      // which must contain it.
      mockPrisma.schemeEnrollmentForm.findUnique.mockResolvedValue({ formSchema: { fields: [{ id: 'fPhone' }] } });
      await service.update(user, 's1', {
        whatsappConfirm: {
          enabled: true,
          templateName: 't',
          recipient: { source: 'FORM_FIELD', formFieldId: 'fPhone' },
          variables: [],
        } as Record<string, unknown>,
      });
      const data = mockPrisma.scheme.update.mock.calls[0][0].data;
      expect(data.metadata).toEqual({
        keepMe: 1, // preserved
        whatsappConfirm: {
          enabled: true,
          templateName: 't',
          recipient: { source: 'FORM_FIELD', formFieldId: 'fPhone' },
          variables: [],
        },
      });
    });

    it('update: rejects an ENABLED config referencing a form field NOT in the saved form (audit FE-F1)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue({ ...activeScheme, metadata: {} });
      mockPrisma.schemeEnrollmentForm.findUnique.mockResolvedValue({ formSchema: { fields: [{ id: 'fOther' }] } });
      await expect(
        service.update(user, 's1', {
          whatsappConfirm: {
            enabled: true,
            templateName: 't',
            recipient: { source: 'FORM_FIELD', formFieldId: 'fGhost' },
            variables: [],
          } as Record<string, unknown>,
        }),
      ).rejects.toThrow(/not in this scheme's saved form/i);
      expect(mockPrisma.scheme.update).not.toHaveBeenCalled();
    });

    it('update: editing other metadata preserves an already-stored whatsappConfirm', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue({
        ...activeScheme,
        metadata: { whatsappConfirm: { enabled: true, templateName: 't', recipient: { source: 'PARTNER_PHONE' }, variables: [] } },
      });
      mockPrisma.scheme.update.mockResolvedValue({ id: 's1' });
      await service.update(user, 's1', { metadata: { theme: 'dark' } });
      const data = mockPrisma.scheme.update.mock.calls[0][0].data;
      expect(data.metadata).toMatchObject({
        theme: 'dark',
        whatsappConfirm: { enabled: true, templateName: 't' },
      });
    });

    it('update: leaves metadata untouched when neither metadata nor whatsappConfirm is sent', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue({ ...activeScheme, metadata: { x: 1 } });
      mockPrisma.scheme.update.mockResolvedValue({ id: 's1' });
      await service.update(user, 's1', { name: 'Renamed' });
      const data = mockPrisma.scheme.update.mock.calls[0][0].data;
      expect(data.metadata).toBeUndefined();
    });
  });

  // ── upsertEnrollmentForm (D11 versioning) ────────────────────────────────────
  describe('upsertEnrollmentForm', () => {
    const dto = { campaignType: 'MIXED' as const, formSchema: { fields: [] } };

    it('starts at version 1 and appends a snapshot when no form exists', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.schemeEnrollmentForm.findUnique.mockResolvedValue(null);
      mockPrisma.schemeEnrollmentForm.upsert.mockResolvedValue({ id: 'f1', version: 1 });
      mockPrisma.schemeEnrollmentFormVersion.create.mockResolvedValue({ id: 'fv1', version: 1 });

      await service.upsertEnrollmentForm(user, 's1', dto);

      expect(mockPrisma.schemeEnrollmentForm.upsert.mock.calls[0][0].create.version).toBe(1);
      expect(mockPrisma.schemeEnrollmentForm.upsert.mock.calls[0][0].update.version).toBe(1);
      expect(mockPrisma.schemeEnrollmentFormVersion.create.mock.calls[0][0].data.version).toBe(1);
    });

    it('bumps to the next version and appends a new snapshot on re-save', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.schemeEnrollmentForm.findUnique.mockResolvedValue({ id: 'f1', version: 3 });
      mockPrisma.schemeEnrollmentForm.upsert.mockResolvedValue({ id: 'f1', version: 4 });
      mockPrisma.schemeEnrollmentFormVersion.create.mockResolvedValue({ id: 'fv4', version: 4 });

      await service.upsertEnrollmentForm(user, 's1', dto);

      expect(mockPrisma.schemeEnrollmentForm.upsert.mock.calls[0][0].update.version).toBe(4);
      expect(mockPrisma.schemeEnrollmentFormVersion.create.mock.calls[0][0].data.version).toBe(4);
    });
  });

  // ── setAudience ──────────────────────────────────────────────────────────────
  describe('setAudience', () => {
    it('stores config only for EXCEL mode (no materialization)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.scheme.update.mockResolvedValue({ id: 's1' });
      const res = await service.setAudience(user, 's1', {
        mode: 'EXCEL',
        selfEnrollAllowed: true,
        frozen: false,
      });
      expect(mockPrisma.outlet.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.schemeOutlet.createMany).not.toHaveBeenCalled();
      expect(res.materializedCount).toBe(0);
    });

    it('does NOT materialize a FILTER live-rule (frozen:false)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.scheme.update.mockResolvedValue({ id: 's1' });
      await service.setAudience(user, 's1', {
        mode: 'FILTER',
        selfEnrollAllowed: false,
        frozen: false,
        filter: { zones: ['MH'], kycApprovedOnly: false },
      });
      expect(mockPrisma.schemeOutlet.createMany).not.toHaveBeenCalled();
    });

    it('rejects a FILTER audience with no filter facet or kycApprovedOnly (B-MED-1)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      // An empty filter would silently snapshot EVERY tenant outlet → must 400.
      await expect(
        service.setAudience(user, 's1', {
          mode: 'FILTER',
          selfEnrollAllowed: false,
          frozen: true,
          filter: { outletTypeIds: [], kycApprovedOnly: false },
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      // …and rejects a completely absent filter too.
      await expect(
        service.setAudience(user, 's1', {
          mode: 'FILTER',
          selfEnrollAllowed: false,
          frozen: true,
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      // Guard runs before any write.
      expect(mockPrisma.scheme.update).not.toHaveBeenCalled();
    });

    it('accepts a FILTER audience narrowed by kycApprovedOnly alone (B-MED-1)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.scheme.update.mockResolvedValue({ id: 's1' });
      await service.setAudience(user, 's1', {
        mode: 'FILTER',
        selfEnrollAllowed: false,
        frozen: false,
        filter: { kycApprovedOnly: true },
      });
      expect(mockPrisma.scheme.update).toHaveBeenCalled();
    });

    it('materializes a FILTER frozen snapshot, deduped + chunked (100/tx)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.scheme.update.mockResolvedValue({ id: 's1' });

      // 150 outlets + one duplicate outletCode → 150 unique rows → 2 chunks (100 + 50).
      const outlets = Array.from({ length: 150 }, (_, i) => ({
        id: `o${i}`,
        outletCode: `OUT${i}`,
        name: `Shop ${i}`,
        partnerId: i % 2 === 0 ? `p${i}` : null,
      }));
      outlets.push({ id: 'odup', outletCode: 'OUT0', name: 'Dup', partnerId: null });
      mockPrisma.outlet.findMany.mockResolvedValue(outlets);
      mockPrisma.schemeOutlet.createMany
        .mockResolvedValueOnce({ count: 100 })
        .mockResolvedValueOnce({ count: 50 });

      const res = await service.setAudience(user, 's1', {
        mode: 'FILTER',
        selfEnrollAllowed: false,
        frozen: true,
        filter: { states: ['MH'], kycApprovedOnly: true },
      });

      // filter passed through to the outlet query
      const where = mockPrisma.outlet.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({ clientId: 't1', deletedAt: null, state: { in: ['MH'] }, isActive: true });

      // chunked into 2 createMany calls of 100 + 50 (duplicate OUT0 dropped)
      expect(mockPrisma.schemeOutlet.createMany).toHaveBeenCalledTimes(2);
      expect(mockPrisma.schemeOutlet.createMany.mock.calls[0][0].data).toHaveLength(100);
      expect(mockPrisma.schemeOutlet.createMany.mock.calls[1][0].data).toHaveLength(50);
      expect(mockPrisma.schemeOutlet.createMany.mock.calls[0][0].skipDuplicates).toBe(true);
      // every row carries the scheme's own id + clientId (§13.3 invariant)
      const firstRow = mockPrisma.schemeOutlet.createMany.mock.calls[0][0].data[0];
      expect(firstRow.schemeId).toBe('s1');
      expect(firstRow.clientId).toBe('t1');
      expect(res.materializedCount).toBe(150);

      // "Removed stays removed": a filter re-materialize does NOT resurrect a previously-removed
      // row (no updateMany clearing deletedAt). Only Restore or an Excel re-upload brings it back.
      expect(mockPrisma.schemeOutlet.updateMany).not.toHaveBeenCalled();
    });

    it('does NOT run the resurrect updateMany for EXCEL mode (nothing materialized)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.scheme.update.mockResolvedValue({ id: 's1' });
      await service.setAudience(user, 's1', { mode: 'EXCEL', selfEnrollAllowed: true, frozen: false });
      expect(mockPrisma.schemeOutlet.updateMany).not.toHaveBeenCalled();
    });
  });

  // ── uploadRoster ─────────────────────────────────────────────────────────────
  describe('uploadRoster', () => {
    const xlsxBuffer = (aoa: (string | number | null)[][]): Buffer => {
      // Lazy require so the spec has no top-level xlsx dependency ordering issue.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const XLSX = require('xlsx');
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Roster');
      return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    };

    it('parses, matches, and chunk-upserts roster rows', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o1', outletCode: 'OUT001', partnerId: 'p1' },
      ]);
      mockPrisma.salesUser.findMany.mockResolvedValue([{ id: 'su1', employeeCode: 'EMP01' }]);
      mockPrisma.schemeOutlet.upsert.mockReturnValue(Promise.resolve({}));

      const buf = xlsxBuffer([
        ['Outlet ID', 'Outlet Name', 'Tagged Employee', 'Slab'],
        ['OUT001', 'Shop One', 'EMP01', 'Gold'], // matched
        ['OUT999', 'Standalone', '', ''], // standalone
      ]);

      const res = await service.uploadRoster(
        user,
        's1',
        { buffer: buf } as Express.Multer.File,
        {},
      );

      expect(res.totalRows).toBe(2);
      expect(res.matchedCount).toBe(1);
      expect(res.standaloneCount).toBe(1);
      expect(mockPrisma.schemeOutlet.upsert).toHaveBeenCalledTimes(2);
      expect(mockPrisma.$transaction).toHaveBeenCalled();
      // roster upsert keyed by the composite unique
      expect(mockPrisma.schemeOutlet.upsert.mock.calls[0][0].where).toEqual({
        schemeId_outletRef: { schemeId: 's1', outletRef: 'OUT001' },
      });
      // Resurrect-on-re-upload: the update branch clears deletedAt so re-uploading a
      // previously-removed outletRef brings the roster row back.
      expect(mockPrisma.schemeOutlet.upsert.mock.calls[0][0].update.deletedAt).toBeNull();
      // Memory-safety: only the problem row (standalone OUT999) is echoed, not the clean match.
      expect(res).not.toHaveProperty('rows');
      expect(res.problemRows.map((r) => r.outletRef)).toEqual(['OUT999']);
      expect(res.problemRowCount).toBe(1);
      expect(res.problemRowsTruncated).toBe(false);
    });

    // ZTMSE (2026-12-10): a zonal admin is never tagged to an outlet — its code is reported as not matched.
    it('a Tagged Employee that is a zonal admin (ZTMSE) is not tagged and is listed as unmatched', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.outlet.findMany.mockResolvedValue([{ id: 'o1', outletCode: 'OUT001', partnerId: 'p1' }]);
      mockPrisma.salesUser.findMany.mockResolvedValue([
        { id: 'zt1', employeeCode: 'ZT1', hierarchyLevel: { code: 'ZONAL' } },
        { id: 'su1', employeeCode: 'EMP01', hierarchyLevel: { code: 'XSR' } },
      ]);
      mockPrisma.schemeOutlet.upsert.mockReturnValue(Promise.resolve({}));
      const buf = xlsxBuffer([
        ['Outlet ID', 'Outlet Name', 'Tagged Employee', 'Slab'],
        ['OUT001', 'Shop One', 'ZT1', 'Gold'],
        ['OUT002', 'Shop Two', 'EMP01', 'Gold'],
      ]);
      const res = await service.uploadRoster(user, 's1', { buffer: buf } as Express.Multer.File, {});
      expect(res.unmatchedEmployeeCodes).toEqual(['ZT1']);
      const tags = mockPrisma.schemeOutlet.upsert.mock.calls.map((c: Array<{ create: { taggedSalesUserId: string | null } }>) => c[0].create.taggedSalesUserId);
      expect(tags).not.toContain('zt1');
      expect(tags).toContain('su1');
    });

    it('reports blankNameCount = UNMATCHED rows with an empty/whitespace name (matched blanks excluded)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      // OUT003 matches a loyalty outlet → its blank name recovers from the master, so it
      // must NOT be counted. OUT001/OUT002 are standalone.
      mockPrisma.outlet.findMany.mockResolvedValue([
        { id: 'o3', outletCode: 'OUT003', partnerId: null },
      ]);
      mockPrisma.salesUser.findMany.mockResolvedValue([]);
      mockPrisma.schemeOutlet.upsert.mockReturnValue(Promise.resolve({}));

      const buf = xlsxBuffer([
        ['Outlet ID', 'Outlet Name', 'Slab'],
        ['OUT001', 'Shop One', 'Gold'], // named, unmatched → not counted
        ['OUT002', '', 'Silver'], // blank, unmatched → COUNTED
        ['OUT003', '   ', 'Bronze'], // blank BUT matched → NOT counted (recovers from master)
      ]);

      const res = await service.uploadRoster(
        user,
        's1',
        { buffer: buf } as Express.Multer.File,
        {},
      );

      expect(res.totalRows).toBe(3);
      expect(res.blankNameCount).toBe(1);
    });

    it('rejects a file with no data rows', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      const buf = xlsxBuffer([['Outlet ID', 'Outlet Name']]);
      await expect(
        service.uploadRoster(user, 's1', { buffer: buf } as Express.Multer.File, {}),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects when no file buffer is supplied', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      await expect(
        service.uploadRoster(user, 's1', undefined as unknown as Express.Multer.File, {}),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ── getRoster ────────────────────────────────────────────────────────────────
  describe('getRoster', () => {
    it('paginates tenant-scoped roster rows', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([{ id: 'ro1' }]);
      mockPrisma.schemeOutlet.count.mockResolvedValue(1);
      const res = await service.getRoster(user, 's1', { page: 1, limit: 50 });
      expect(mockPrisma.schemeOutlet.findMany.mock.calls[0][0].where).toEqual({
        schemeId: 's1',
        clientId: 't1',
        deletedAt: null, // soft-removed rows excluded
      });
      expect(res.pagination).toEqual({ page: 1, limit: 50, total: 1, pages: 1 });
    });
  });

  // ── removeRoster / restoreRoster / getRemovedRoster (soft-delete) ─────────────
  describe('removeRoster', () => {
    it('soft-removes only own scheme+client rows, counts live enrollments + notFound', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.schemeEnrollment.count.mockResolvedValue(2); // 2 of the removed rows had a live enrollment
      mockPrisma.schemeOutlet.updateMany.mockResolvedValue({ count: 3 }); // 3 of 4 ids removed

      const res = await service.removeRoster(user, 's1', {
        schemeOutletIds: ['a', 'b', 'c', 'd'],
      });

      // update scoped to own scheme+client, only not-yet-removed ids
      expect(mockPrisma.schemeOutlet.updateMany.mock.calls[0][0].where).toEqual({
        schemeId: 's1',
        clientId: 't1',
        id: { in: ['a', 'b', 'c', 'd'] },
        deletedAt: null,
      });
      expect(mockPrisma.schemeOutlet.updateMany.mock.calls[0][0].data.deletedAt).toBeInstanceOf(Date);
      // live-enrollment count scoped through the (soon-to-be-removed) rows
      expect(mockPrisma.schemeEnrollment.count.mock.calls[0][0].where).toEqual({
        deletedAt: null,
        schemeOutlet: { id: { in: ['a', 'b', 'c', 'd'] }, schemeId: 's1', clientId: 't1', deletedAt: null },
      });
      expect(res).toEqual({ removed: 3, removedWithEnrollment: 2, notFound: 1 });
    });

    it('is idempotent — an already-removed id falls out (deletedAt:null) and counts as notFound', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.schemeEnrollment.count.mockResolvedValue(0);
      mockPrisma.schemeOutlet.updateMany.mockResolvedValue({ count: 0 });
      const res = await service.removeRoster(user, 's1', { schemeOutletIds: ['already-gone'] });
      expect(res).toEqual({ removed: 0, removedWithEnrollment: 0, notFound: 1 });
    });

    it('404s a cross-tenant / deleted scheme (no write)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(null);
      await expect(
        service.removeRoster(user, 'sX', { schemeOutletIds: ['a'] }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mockPrisma.schemeOutlet.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('restoreRoster', () => {
    it('restores only currently-removed rows (deletedAt:{not:null}); live ids count as notFound', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.schemeOutlet.updateMany.mockResolvedValue({ count: 1 }); // 1 of 2 was removed
      const res = await service.restoreRoster(user, 's1', { schemeOutletIds: ['x', 'y'] });
      expect(mockPrisma.schemeOutlet.updateMany.mock.calls[0][0]).toEqual({
        where: { schemeId: 's1', clientId: 't1', id: { in: ['x', 'y'] }, deletedAt: { not: null } },
        data: { deletedAt: null },
      });
      expect(res).toEqual({ restored: 1, notFound: 1 });
    });
  });

  describe('getRemovedRoster', () => {
    it('returns ONLY deletedAt != null rows, newest-removed first, same shape as getRoster', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([
        { id: 'ro1', deletedAt: new Date('2026-08-01'), enrollment: null },
      ]);
      mockPrisma.schemeOutlet.count.mockResolvedValue(1);
      const res = await service.getRemovedRoster(user, 's1', { page: 1, limit: 50 });
      expect(mockPrisma.schemeOutlet.findMany.mock.calls[0][0].where).toEqual({
        schemeId: 's1',
        clientId: 't1',
        deletedAt: { not: null },
      });
      expect(mockPrisma.schemeOutlet.findMany.mock.calls[0][0].orderBy).toEqual({ deletedAt: 'desc' });
      expect(res.roster[0]).toMatchObject({ id: 'ro1' });
      expect(res.pagination).toEqual({ page: 1, limit: 50, total: 1, pages: 1 });
    });
  });

  // ── removeRosterByUpload (bulk remove by Excel of Outlet IDs) ─────────────────
  describe('removeRosterByUpload', () => {
    const xlsxBuffer = (aoa: (string | number | null)[][]): Buffer => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const XLSX = require('xlsx');
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Remove');
      return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    };
    const buf = () =>
      xlsxBuffer([
        ['Outlet ID', 'Note'],
        ['OUT1', 'x'],
        ['OUT2', 'y'],
        ['OUT3', 'gone'], // no live roster row → not found
        ['OUT1', 'dup'], // duplicate ref → de-duped, counted once
      ]);

    it('dryRun preview resolves refs → live rows, counts hidden enrollments, and NEVER writes', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([
        { id: 'ro1', outletRef: 'OUT1' },
        { id: 'ro2', outletRef: 'OUT2' },
      ]);
      mockPrisma.schemeEnrollment.count.mockResolvedValue(1); // one of the two has a live enrollment

      const res = await service.removeRosterByUpload(
        user, 's1', { buffer: buf() } as Express.Multer.File, { dryRun: 'true' },
      );

      // resolve scoped to own scheme/client + LIVE rows only, on the DISTINCT refs
      expect(mockPrisma.schemeOutlet.findMany.mock.calls[0][0].where).toEqual({
        schemeId: 's1',
        clientId: 't1',
        deletedAt: null,
        outletRef: { in: ['OUT1', 'OUT2', 'OUT3'] },
      });
      expect(res).toEqual({
        dryRun: true,
        totalRefs: 3, // OUT1 de-duped
        willRemove: 2,
        withEnrollmentCount: 1,
        notFoundCount: 1,
        notFoundRefs: ['OUT3'],
      });
      // A preview must not touch the roster.
      expect(mockPrisma.schemeOutlet.updateMany).not.toHaveBeenCalled();
    });

    it('performs the soft-delete (dryRun:false), scoped + chunk-safe, and reports not-found refs', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([
        { id: 'ro1', outletRef: 'OUT1' },
        { id: 'ro2', outletRef: 'OUT2' },
      ]);
      mockPrisma.schemeEnrollment.count.mockResolvedValue(1);
      mockPrisma.schemeOutlet.updateMany.mockResolvedValue({ count: 2 });

      const res = await service.removeRosterByUpload(
        user, 's1', { buffer: buf() } as Express.Multer.File, { dryRun: 'false' },
      );

      expect(mockPrisma.schemeOutlet.updateMany.mock.calls[0][0].where).toEqual({
        schemeId: 's1',
        clientId: 't1',
        id: { in: ['ro1', 'ro2'] },
        deletedAt: null,
      });
      expect(mockPrisma.schemeOutlet.updateMany.mock.calls[0][0].data.deletedAt).toBeInstanceOf(Date);
      expect(res).toEqual({
        dryRun: false,
        totalRefs: 3,
        removed: 2,
        removedWithEnrollment: 1,
        notFoundCount: 1,
        notFoundRefs: ['OUT3'],
      });
    });

    it('SAFE DEFAULT — an omitted dryRun previews, it never performs an unconfirmed removal', async () => {
      // Guards the "boolean DTO + enableImplicitConversion = fail-open" trap: only an explicit
      // 'false'/'0' may write; anything else (incl. absent) must stay a no-write preview.
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([{ id: 'ro1', outletRef: 'OUT1' }]);
      mockPrisma.schemeEnrollment.count.mockResolvedValue(0);

      const res = await service.removeRosterByUpload(
        user, 's1', { buffer: buf() } as Express.Multer.File, {}, // dryRun omitted
      );

      expect(res).toMatchObject({ dryRun: true });
      expect(mockPrisma.schemeOutlet.updateMany).not.toHaveBeenCalled();
    });

    it('when NO ref matches a live row: willRemove 0, no enrollment count, no write', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      mockPrisma.schemeOutlet.findMany.mockResolvedValue([]); // nothing live
      const res = await service.removeRosterByUpload(
        user, 's1', { buffer: buf() } as Express.Multer.File, { dryRun: 'true' },
      );
      expect(res).toMatchObject({ dryRun: true, willRemove: 0, withEnrollmentCount: 0, notFoundCount: 3 });
      expect(mockPrisma.schemeEnrollment.count).not.toHaveBeenCalled();
      expect(mockPrisma.schemeOutlet.updateMany).not.toHaveBeenCalled();
    });

    it('rejects a file with no Outlet IDs (header only)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      await expect(
        service.removeRosterByUpload(user, 's1', { buffer: xlsxBuffer([['Outlet ID']]) } as Express.Multer.File, {}),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.schemeOutlet.findMany).not.toHaveBeenCalled();
    });

    it('rejects when no file buffer is supplied', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(activeScheme);
      await expect(
        service.removeRosterByUpload(user, 's1', undefined as unknown as Express.Multer.File, {}),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('404s a cross-tenant / deleted scheme before any parse or write', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue(null);
      await expect(
        service.removeRosterByUpload(user, 'sX', { buffer: buf() } as Express.Multer.File, { dryRun: 'true' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mockPrisma.schemeOutlet.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.schemeOutlet.updateMany).not.toHaveBeenCalled();
    });
  });
  // Roster export: an uploaded cell holding a stored scheme-media key is a signed-in link, never raw text.
  describe('getRosterExport — media keys in uploaded columns', () => {
    const ORIG = process.env.TENANT_LINK_ENV;
    afterEach(() => {
      if (ORIG === undefined) delete process.env.TENANT_LINK_ENV;
      else process.env.TENANT_LINK_ENV = ORIG;
    });
    const read = async (file: StreamableFile) => {
      const chunks: Buffer[] = [];
      await new Promise<void>((res, rej) => file.getStream().on('data', (c: Buffer) => chunks.push(Buffer.from(c))).on('end', () => res()).on('error', rej));
      return XLSX.read(Buffer.concat(chunks), { type: 'buffer' });
    };
    const roster = (pv: Record<string, unknown>) => [{
      outletRef: 'A1', outletName: 'Shop', matchedOutletId: null, prefillValues: pv,
      matchedOutlet: null, taggedSalesUser: null, enrollment: null,
    }];

    it('links the key on the tenant host and adds an About sheet; no raw scheme-media/ text anywhere', async () => {
      process.env.TENANT_LINK_ENV = 'production';
      mockPrisma.scheme.findFirst.mockResolvedValue({ ...activeScheme, code: 'SC1' });
      mockPrisma.schemeOutlet.findMany.mockResolvedValue(roster({ Beat: 'North', Board: 'scheme-media/t1/2026-09/b.jpg' }));
      mockPrisma.clientDomain.findMany.mockResolvedValue([]);
      const wb = await read(await service.getRosterExport(user, 's1'));
      expect(mockPrisma.clientDomain.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { clientId: 't1' } }));
      const ws = wb.Sheets['Roster'];
      const hdr = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1 })[0] as string[];
      const cell = ws[XLSX.utils.encode_cell({ r: 1, c: hdr.indexOf('Board') })] as XLSX.CellObject;
      expect(cell.v).toBe('Open photo');
      expect(cell.l?.Target).toBe(`https://t1.gifsy.in/schemes/photo?key=${encodeURIComponent('scheme-media/t1/2026-09/b.jpg')}`);
      expect(wb.SheetNames).toEqual(['Roster', 'About']);
      const texts = wb.SheetNames.flatMap((n) => Object.keys(wb.Sheets[n]).filter((a) => !a.startsWith('!')).map((a) => String((wb.Sheets[n][a] as XLSX.CellObject).v ?? '')));
      expect(texts.filter((t) => t.includes('scheme-media/'))).toEqual([]);
    });

    it('a roster with no media keys is unchanged (one Roster sheet, values as-is)', async () => {
      mockPrisma.scheme.findFirst.mockResolvedValue({ ...activeScheme, code: 'SC1' });
      mockPrisma.schemeOutlet.findMany.mockResolvedValue(roster({ Beat: 'North' }));
      mockPrisma.clientDomain.findMany.mockResolvedValue([]);
      const wb = await read(await service.getRosterExport(user, 's1'));
      expect(wb.SheetNames).toEqual(['Roster']);
      expect(XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets['Roster'])[0].Beat).toBe('North');
    });
  });
});
