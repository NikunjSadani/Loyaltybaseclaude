// Unit tests for GifsyService — mirrors the tickets.service.spec.ts template.
// Covers the GIFSY_ADMIN-only guard, the registry projection, default-flag
// fallback, and the "only supplied fields" upsert semantics ported from the
// Next routes.
// Run: npx jest src/gifsy/gifsy.service.spec.ts

import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { GifsyService, diffFeatureKeys } from './gifsy.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { AdminCoreService } from '../admin-core/admin-core.service';
import { TenantService } from '../tenant/tenant.service';
import { GifsyTenantGrantService } from '../common/rbac/gifsy-tenant-grant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { ScratchOnlyClientsService } from '../scratch/scratch-only/scratch-only-clients.service';

const mockPrisma = {
  client: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
  // "Hide the tier" OFF→ON reads the tenant's campaign templates (none by default).
  scratchCampaign: { findMany: jest.fn(async () => []) },
  outletType: { findMany: jest.fn(), findFirst: jest.fn() },
  outletTypeClientConfig: { findMany: jest.fn(), upsert: jest.fn(), findUnique: jest.fn() },
  auditLog: { count: jest.fn(), findMany: jest.fn(), create: jest.fn() },
  clientDomain: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    deleteMany: jest.fn(),
    update: jest.fn(),
  },
  $transaction: jest.fn(),
  // updateClient takes a row lock (SELECT … FOR UPDATE) before merging features.
  $executeRaw: jest.fn(),
};

const mockStorage = {
  generateKey: jest.fn(),
  uploadFile: jest.fn(),
};

// The tenant-targeted wallet-settings path DELEGATES to these real services; the
// specs assert on the delegation (args) rather than re-implementing their bodies.
const mockAdminCore = {
  upsertSetting: jest.fn(),
  setPointsExpiry: jest.fn(),
  getPointsExpiry: jest.fn(),
};

const mockTenantSettings = {
  getEffectiveSettings: jest.fn(),
};

// @Global TenantService — createClient/updateClient bust its resolveClient cache
// after a console write so a stale feature/status can't be served for 5 min.
const mockTenant = {
  invalidateCache: jest.fn(),
};

// Scratch-only API block (2026-12-09): create / features save set the brand's scratch-only answer at once.
const mockScratchOnly = { invalidate: jest.fn() };

const gifsy: JwtPayload = { sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'deoleo', phone: '', name: '' };
const partner: JwtPayload = { sub: 'user1', role: 'RETAILER', clientId: 'deoleo', phone: '', name: '' };

// Valid magic-byte prefixes for the upload tests.
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const PDF_BYTES = Buffer.from('%PDF-1.7\n');

describe('GifsyService', () => {
  let service: GifsyService;

  beforeEach(async () => {
    jest.clearAllMocks();
    // $transaction runs the callback with the mock client as the tx handle so
    // tx.client.* / tx.clientDomain.* resolve against the same sub-mocks.
    mockPrisma.$transaction.mockImplementation(async (arg: unknown) =>
      // Callback form (client create/update) runs the cb with the mock tx handle;
      // array form (getSecurityEvents count+findMany) resolves each queued promise.
      typeof arg === 'function'
        ? (arg as (tx: typeof mockPrisma) => unknown)(mockPrisma)
        : Promise.all(arg as Promise<unknown>[]),
    );
    // Default: no custom domains (getClientDetail + non-domain paths never crash).
    mockPrisma.clientDomain.findMany.mockResolvedValue([]);
    mockPrisma.clientDomain.findFirst.mockResolvedValue(null);
    // Default: no existing tenants → the createClient order-number-code collision
    // guard finds no clash unless a test supplies one. (listClients/getOverview
    // override this in-body.)
    mockPrisma.client.findMany.mockResolvedValue([]);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GifsyService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StorageService, useValue: mockStorage },
        { provide: AdminCoreService, useValue: mockAdminCore },
        { provide: TenantSettingsService, useValue: mockTenantSettings },
        { provide: TenantService, useValue: mockTenant },
        // Scratch-only API block (2026-12-09): required dependency; the save paths call invalidate(clientId, value).
        { provide: ScratchOnlyClientsService, useValue: mockScratchOnly },
        // P5 tenant-grant resolver — used by myAssumableClients (owner path returns 'ALL').
        {
          provide: GifsyTenantGrantService,
          useValue: {
            grantedTenantIds: jest.fn().mockResolvedValue(new Set<string>()),
            mayOperateOnTenant: jest.fn().mockResolvedValue(false),
            invalidate: jest.fn(),
            clearCache: jest.fn(),
          },
        },
      ],
    }).compile();
    service = module.get(GifsyService);
  });

  describe('listClients', () => {
    it('throws Forbidden for non-GIFSY callers', async () => {
      await expect(service.listClients(partner)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('projects every tenant from the canonical Client table (no World-A partnerClassCount)', async () => {
      mockPrisma.client.findMany.mockResolvedValue([
        {
          id: 'deoleo',
          internalName: 'Deoleo India',
          status: 'ACTIVE',
          onboardedAt: new Date('2025-01-01'),
          branding: { displayName: 'Deoleo', primaryColor: '#000', supportEmail: 'help@deoleo.in', productBrands: ['Figaro'] },
          features: { visibilityInvoiceModule: true, kycApprovalFlow: true, walletModule: true, salesTeamApp: true, referralModule: false },
        },
      ]);
      const { clients } = await service.listClients(gifsy);
      expect(clients).toHaveLength(1);
      const deoleo = clients.find((c) => c.slug === 'deoleo')!;
      expect(deoleo.internalName).toBe('Deoleo India');
      expect(deoleo.displayName).toBe('Deoleo');
      expect((deoleo as Record<string, unknown>).partnerClassCount).toBeUndefined();
      expect(deoleo.features).toEqual({
        visibilityInvoiceModule: true,
        kycApprovalFlow: true,
        walletModule: true,
        salesTeamApp: true,
        referralModule: false,
        scratchCards: false,
      });
    });

    it('projects scratchCards true only when stored === true (scratch picker lists only these)', async () => {
      mockPrisma.client.findMany.mockResolvedValue([
        { id: 'pladis', internalName: 'Pladis', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'), branding: {}, features: { scratchCards: true } },
        { id: 'odd', internalName: 'Odd', status: 'ACTIVE', onboardedAt: new Date('2025-01-02'), branding: {}, features: { scratchCards: 'yes' } },
      ]);
      const { clients } = await service.listClients(gifsy);
      expect(clients.find((c) => c.slug === 'pladis')!.features.scratchCards).toBe(true);
      expect(clients.find((c) => c.slug === 'odd')!.features.scratchCards).toBe(false);
    });
  });

  describe('createClient', () => {
    it('F2: rejects the reserved platform slug "gifsy" (would enable GIFSY_ADMIN minting)', async () => {
      await expect(
        service.createClient(gifsy, { slug: 'gifsy', internalName: 'Rogue' } as never),
      ).rejects.toBeInstanceOf(ConflictException);
      // Rejected before any DB write.
      expect(mockPrisma.client.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.client.create).not.toHaveBeenCalled();
    });

    it('F2: rejects reserved slugs case-insensitively (e.g. "API")', async () => {
      await expect(
        service.createClient(gifsy, { slug: 'API', internalName: 'X' } as never),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('BUG-3: rejects a slug whose order-number code collides with an existing tenant', async () => {
      // "deo-leo" and the existing "deoleo" both normalise to code DEOLEO → they would
      // share an order-number prefix AND advisory-lock key. Reject at creation time.
      mockPrisma.client.findUnique.mockResolvedValue(null); // exact slug is free
      mockPrisma.client.findMany.mockResolvedValue([{ id: 'deoleo' }]);
      await expect(
        service.createClient(gifsy, { slug: 'deo-leo', internalName: 'Rogue' } as never),
      ).rejects.toBeInstanceOf(ConflictException);
      // Rejected before any client row is written.
      expect(mockPrisma.client.create).not.toHaveBeenCalled();
    });

    it('BUG-3: allows a slug whose order-number code does NOT collide', async () => {
      mockPrisma.client.findUnique.mockResolvedValue(null);
      mockPrisma.client.findMany.mockResolvedValue([{ id: 'deoleo' }]); // ACME ≠ DEOLEO
      mockPrisma.client.create.mockResolvedValue({
        id: 'acme',
        internalName: 'Acme',
        status: 'ONBOARDING',
        onboardedAt: new Date('2026-07-01'),
        branding: {},
        features: {},
      });
      mockPrisma.outletType.findMany.mockResolvedValue([]);
      mockPrisma.clientDomain.findFirst.mockResolvedValue(null);
      mockPrisma.clientDomain.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: 'c1', clientId: 'acme', domain: 'acme.gifsy.in', isPrimary: false },
        ]);

      const res = await service.createClient(gifsy, { slug: 'acme', internalName: 'Acme' } as never);

      expect(mockPrisma.client.create).toHaveBeenCalled();
      expect(res.slug).toBe('acme');
      // Scratch-only set: the new brand's answer is set at once (strict boolean from the stored features).
      expect(mockScratchOnly.invalidate).toHaveBeenLastCalledWith('acme', false);
    });
  });

  describe('updateClient', () => {
    it('throws NotFound when the slug has no client row', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(null);
      await expect(
        service.updateClient(gifsy, 'nope', { primaryColor: '#fff' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('merges branding, preserving logoUrl + productBrands on a partial PATCH', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'deoleo',
        internalName: 'Deoleo India',
        status: 'ACTIVE',
        onboardedAt: new Date('2025-01-01'),
        branding: { displayName: 'Deoleo', primaryColor: '#000', logoUrl: 'https://cdn/logo.png', productBrands: ['Figaro'] },
        features: {},
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'deoleo',
        internalName: 'Deoleo India',
        status: 'ACTIVE',
        onboardedAt: new Date('2025-01-01'),
        branding: data.branding,
        features: {},
      }));

      mockScratchOnly.invalidate.mockClear();
      const res = await service.updateClient(gifsy, 'deoleo', { primaryColor: '#16a34a' });
      expect(mockScratchOnly.invalidate).toHaveBeenCalledWith('deoleo', false);

      const written = mockPrisma.client.update.mock.calls[0][0].data.branding;
      // Only primaryColor changed; logoUrl + productBrands + displayName survive.
      expect(written).toEqual({
        displayName: 'Deoleo',
        primaryColor: '#16a34a',
        logoUrl: 'https://cdn/logo.png',
        productBrands: ['Figaro'],
      });
      // Projection mirrors createClient/listClients.
      expect(res.slug).toBe('deoleo');
      expect(res.primaryColor).toBe('#16a34a');
      expect(res.logoUrl).toBe('https://cdn/logo.png');
      expect(res.productBrands).toEqual(['Figaro']);
      // The resolveClient cache is busted so the edit takes effect immediately.
      expect(mockTenant.invalidateCache).toHaveBeenCalledWith('deoleo');
    });

    describe('appName (installed-app / tab / header name)', () => {
      const row = (branding: Record<string, unknown>) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'), branding, features: {},
      });
      beforeEach(() => {
        mockPrisma.client.update.mockImplementation(async ({ data }) => row(data.branding));
      });

      it('stores a trimmed appName in branding, keeping displayName + other keys', async () => {
        mockPrisma.client.findFirst.mockResolvedValue(row({ displayName: 'Bajaj Consumer Care Ltd', logoUrl: '/l.png' }));
        const res = await service.updateClient(gifsy, 'bajaj', { appName: '  Bajaj Loyalty Club ' });
        expect(mockPrisma.client.update.mock.calls[0][0].data.branding).toEqual({
          displayName: 'Bajaj Consumer Care Ltd', logoUrl: '/l.png', appName: 'Bajaj Loyalty Club',
        });
        expect(res.appName).toBe('Bajaj Loyalty Club');
        expect(res.displayName).toBe('Bajaj Consumer Care Ltd');
        expect(mockTenant.invalidateCache).toHaveBeenCalledWith('bajaj');
      });

      it('an empty / whitespace appName CLEARS the key (falls back to displayName)', async () => {
        mockPrisma.client.findFirst.mockResolvedValue(row({ displayName: 'Bajaj Consumer Care Ltd', appName: 'Old' }));
        const res = await service.updateClient(gifsy, 'bajaj', { appName: '   ' });
        const written = mockPrisma.client.update.mock.calls[0][0].data.branding;
        expect(written).toEqual({ displayName: 'Bajaj Consumer Care Ltd' });
        expect(written).not.toHaveProperty('appName');
        expect(res.appName).toBe('');
      });

      it('appName: null CLEARS the key instead of throwing (no 500)', async () => {
        mockPrisma.client.findFirst.mockResolvedValue(row({ displayName: 'Bajaj Consumer Care Ltd', appName: 'Old' }));
        const res = await service.updateClient(gifsy, 'bajaj', { appName: null as unknown as string });
        const written = mockPrisma.client.update.mock.calls[0][0].data.branding;
        expect(written).not.toHaveProperty('appName');
        expect(res.appName).toBe('');
      });

      it('rejects an appName over 40 chars (after trim) before any write', async () => {
        mockPrisma.client.findFirst.mockResolvedValue(row({ displayName: 'X' }));
        await expect(service.updateClient(gifsy, 'bajaj', { appName: 'a'.repeat(41) })).rejects.toBeInstanceOf(BadRequestException);
        expect(mockPrisma.client.update).not.toHaveBeenCalled();
        // exactly 40 (with padding) is fine
        await service.updateClient(gifsy, 'bajaj', { appName: ` ${'a'.repeat(40)} ` });
        expect(mockPrisma.client.update).toHaveBeenCalled();
      });

      it('a PATCH without appName leaves an existing appName untouched', async () => {
        mockPrisma.client.findFirst.mockResolvedValue(row({ displayName: 'B', appName: 'Keep Me' }));
        const res = await service.updateClient(gifsy, 'bajaj', { primaryColor: '#430441' });
        expect(mockPrisma.client.update.mock.calls[0][0].data.branding.appName).toBe('Keep Me');
        expect(res.appName).toBe('Keep Me');
      });
    });

    it('projects supportPhone + invoicePrefix from the merged branding (edit form can reflect them)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'deoleo',
        internalName: 'Deoleo India',
        status: 'ACTIVE',
        onboardedAt: new Date('2025-01-01'),
        branding: {
          displayName: 'Deoleo',
          supportEmail: 'help@deoleo.in',
          supportPhone: '9900000000',
          invoicePrefix: 'DEO',
        },
        features: {},
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'deoleo',
        internalName: 'Deoleo India',
        status: 'ACTIVE',
        onboardedAt: new Date('2025-01-01'),
        branding: data.branding,
        features: {},
      }));

      const res = await service.updateClient(gifsy, 'deoleo', { supportPhone: '9900000001' });

      // Both flat fields are surfaced so the Gifsy console edit form reflects them after save.
      expect(res.supportPhone).toBe('9900000001');
      expect(res.invoicePrefix).toBe('DEO');
      expect(res.supportEmail).toBe('help@deoleo.in');
    });

    it('writes status top-level without touching the branding blob', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'deoleo',
        internalName: 'Deoleo India',
        status: 'ONBOARDING',
        onboardedAt: new Date('2025-01-01'),
        branding: { displayName: 'Deoleo' },
        features: {},
      });
      mockPrisma.client.update.mockResolvedValue({
        id: 'deoleo',
        internalName: 'Deoleo India',
        status: 'ACTIVE',
        onboardedAt: new Date('2025-01-01'),
        branding: { displayName: 'Deoleo' },
        features: {},
      });

      const res = await service.updateClient(gifsy, 'deoleo', { status: 'ACTIVE' });

      const data = mockPrisma.client.update.mock.calls[0][0].data;
      expect(data.status).toBe('ACTIVE');
      expect(data.branding).toBeUndefined(); // no branding field supplied → blob untouched
      expect(res.status).toBe('ACTIVE');
    });

    it('merges features without dropping existing keys', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'deoleo',
        internalName: 'Deoleo India',
        status: 'ACTIVE',
        onboardedAt: new Date('2025-01-01'),
        branding: {},
        features: { walletModule: true, kycApprovalFlow: true },
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'deoleo',
        internalName: 'Deoleo India',
        status: 'ACTIVE',
        onboardedAt: new Date('2025-01-01'),
        branding: {},
        features: data.features,
      }));

      await service.updateClient(gifsy, 'deoleo', { features: { salesTeamApp: true } });

      const written = mockPrisma.client.update.mock.calls[0][0].data.features;
      // New key added; existing keys preserved.
      expect(written).toEqual({ walletModule: true, kycApprovalFlow: true, salesTeamApp: true });
    });

    it('RETURN projection echoes the toggled console flag incl. the Hubble money-path key', async () => {
      // Regression: the PATCH return previously projected only 5 feature keys, so the operator
      // console silently reverted the un-echoed switches (incl. hubbleVoucherEnabled) in-session.
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: {},
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features,
      }));

      const res = await service.updateClient(gifsy, 'bajaj', { features: { hubbleVoucherEnabled: true } });
      const feats = res.features as unknown as Record<string, boolean>;
      expect(feats.hubbleVoucherEnabled).toBe(true);
      // Full console set is present (coerced), not a partial projection.
      expect(feats.rbacEnforcement).toBe(false);
      expect(feats.campaignEnrollmentForm).toBe(false);
    });

    it('round-trips the catalogueMrpSlash flag through the PATCH projection (merged + echoed)', async () => {
      // The per-tenant MRP-slash console toggle must survive the update merge and be echoed on
      // the return (so the console reflects it immediately), with a default-OFF for any tenant
      // whose blob never set it — Deoleo stays byte-identical.
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: { walletModule: true },
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features,
      }));

      const res = await service.updateClient(gifsy, 'bajaj', { features: { catalogueMrpSlash: true } });

      // Persisted: flag merged in without dropping the sibling walletModule.
      const written = mockPrisma.client.update.mock.calls[0][0].data.features;
      expect(written).toEqual({ walletModule: true, catalogueMrpSlash: true });
      // Projected: echoed true on the return payload.
      const feats = res.features as unknown as Record<string, boolean>;
      expect(feats.catalogueMrpSlash).toBe(true);
    });

    it('projects catalogueMrpSlash:false when a tenant blob never set it (Deoleo byte-identical default)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: { walletModule: true },
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: data.features,
      }));

      const res = await service.updateClient(gifsy, 'deoleo', { status: 'ACTIVE' });
      const feats = res.features as unknown as Record<string, boolean>;
      expect(feats.catalogueMrpSlash).toBe(false);
    });

    it('JOB A: round-trips captureBankAtRedemption through the PATCH projection; defaults OFF for a tenant that never set it', async () => {
      // Bajaj turns it ON via the console → echoed true. Deoleo (blob never set it) → projected false
      // so it stays byte-identical until explicitly enabled.
      mockPrisma.client.findFirst.mockResolvedValueOnce({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: { walletModule: true },
      });
      mockPrisma.client.update.mockImplementationOnce(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features,
      }));
      const onRes = await service.updateClient(gifsy, 'bajaj', { features: { captureBankAtRedemption: true } });
      expect((onRes.features as unknown as Record<string, boolean>).captureBankAtRedemption).toBe(true);

      mockPrisma.client.findFirst.mockResolvedValueOnce({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: { walletModule: true },
      });
      mockPrisma.client.update.mockImplementationOnce(async ({ data }) => ({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: data.features,
      }));
      const offRes = await service.updateClient(gifsy, 'deoleo', { status: 'ACTIVE' });
      expect((offRes.features as unknown as Record<string, boolean>).captureBankAtRedemption).toBe(false);
    });

    it("offer tiles: round-trips offerTiles through the PATCH projection; defaults OFF for a tenant that never set it", async () => {
      mockPrisma.client.findFirst.mockResolvedValueOnce({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: { walletModule: true },
      });
      mockPrisma.client.update.mockImplementationOnce(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features,
      }));
      const onRes = await service.updateClient(gifsy, 'bajaj', { features: { offerTiles: true } });
      expect((onRes.features as unknown as Record<string, boolean>).offerTiles).toBe(true);

      mockPrisma.client.findFirst.mockResolvedValueOnce({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: { walletModule: true },
      });
      mockPrisma.client.update.mockImplementationOnce(async ({ data }) => ({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: data.features,
      }));
      const offRes = await service.updateClient(gifsy, 'deoleo', { status: 'ACTIVE' });
      expect((offRes.features as unknown as Record<string, boolean>).offerTiles).toBe(false);
    });

    it("sales import: round-trips salesImport through the PATCH projection; defaults OFF for a tenant that never set it", async () => {
      mockPrisma.client.findFirst.mockResolvedValueOnce({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: { walletModule: true },
      });
      mockPrisma.client.update.mockImplementationOnce(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features,
      }));
      const savedRunner = process.env.SALES_IMPORT_RUNNER;
      process.env.SALES_IMPORT_RUNNER = 'inline'; // M1: switching ON needs a configured runner
      let onRes;
      try {
        onRes = await service.updateClient(gifsy, 'bajaj', { features: { salesImport: true } });
      } finally {
        if (savedRunner === undefined) delete process.env.SALES_IMPORT_RUNNER;
        else process.env.SALES_IMPORT_RUNNER = savedRunner;
      }
      expect((onRes.features as unknown as Record<string, boolean>).salesImport).toBe(true);

      mockPrisma.client.findFirst.mockResolvedValueOnce({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: { walletModule: true },
      });
      mockPrisma.client.update.mockImplementationOnce(async ({ data }) => ({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: data.features,
      }));
      const offRes = await service.updateClient(gifsy, 'deoleo', { status: 'ACTIVE' });
      expect((offRes.features as unknown as Record<string, boolean>).salesImport).toBe(false);
    });

    describe('M1: salesImport cannot be switched ON while the background processor is not configured', () => {
      const RUNNER_KEYS = ['SALES_IMPORT_RUNNER', 'SALES_IMPORT_JOB', 'GCP_PROJECT', 'GCP_PROJECT_ID'] as const;
      const saved: Record<string, string | undefined> = {};
      const MSG = "Sales Import can't be switched on here yet: the background processor isn't set up in this environment.";
      beforeEach(() => {
        for (const k of RUNNER_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
      });
      afterEach(() => {
        for (const k of RUNNER_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      });
      const tenant = (features: Record<string, unknown>) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'), branding: {}, features,
      });
      const echoUpdate = () =>
        mockPrisma.client.update.mockImplementationOnce(async ({ data }) => ({ ...tenant({}), features: data.features }));

      it.each([
        ['unset', {}],
        ["'none'", { SALES_IMPORT_RUNNER: 'none' }],
        ['job without SALES_IMPORT_JOB', { SALES_IMPORT_RUNNER: 'job', GCP_PROJECT: 'p' }],
      ])('PATCH ON with the runner %s → 400 with the operator message; nothing written', async (_l, env) => {
        Object.assign(process.env, env);
        mockPrisma.client.findFirst.mockResolvedValueOnce(tenant({ walletModule: true }));
        const p = service.updateClient(gifsy, 'bajaj', { features: { salesImport: true } });
        await expect(p).rejects.toBeInstanceOf(BadRequestException);
        mockPrisma.client.findFirst.mockResolvedValueOnce(tenant({ walletModule: true }));
        await expect(service.updateClient(gifsy, 'bajaj', { features: { salesImport: true } })).rejects.toThrow(MSG);
        expect(mockPrisma.client.update).not.toHaveBeenCalled();
      });

      it('PATCH ON with a job runner fully configured → allowed', async () => {
        Object.assign(process.env, { SALES_IMPORT_RUNNER: 'job', SALES_IMPORT_JOB: 'gifsy-sales-import', GCP_PROJECT: 'p' });
        mockPrisma.client.findFirst.mockResolvedValueOnce(tenant({}));
        echoUpdate();
        const res = await service.updateClient(gifsy, 'bajaj', { features: { salesImport: true } });
        expect((res.features as unknown as Record<string, boolean>).salesImport).toBe(true);
      });

      it('switching OFF, and re-sending ON for a tenant already ON, are never blocked (other toggles keep working)', async () => {
        // updateClient reads the row twice: a pre-check read + the locked re-read inside the tx.
        mockPrisma.client.findFirst.mockResolvedValueOnce(tenant({ salesImport: true })).mockResolvedValueOnce(tenant({ salesImport: true }));
        echoUpdate();
        const off = await service.updateClient(gifsy, 'bajaj', { features: { salesImport: false } });
        expect((off.features as unknown as Record<string, boolean>).salesImport).toBe(false);

        mockPrisma.client.findFirst.mockResolvedValueOnce(tenant({ salesImport: true })).mockResolvedValueOnce(tenant({ salesImport: true }));
        echoUpdate();
        const again = await service.updateClient(gifsy, 'bajaj', { features: { salesImport: true, walletModule: true } });
        expect((again.features as unknown as Record<string, boolean>).salesImport).toBe(true);
      });

      it('an unrelated toggle on a tenant without salesImport (e.g. Deoleo) is unaffected', async () => {
        mockPrisma.client.findFirst.mockResolvedValueOnce({ ...tenant({ walletModule: true }), id: 'deoleo' });
        echoUpdate();
        const res = await service.updateClient(gifsy, 'deoleo', { features: { offerTiles: true } });
        expect((res.features as unknown as Record<string, boolean>).offerTiles).toBe(true);
      });

      it('createClient with features.salesImport=true → 400 before any DB write', async () => {
        await expect(
          service.createClient(gifsy, { slug: 'newco', internalName: 'N', features: { salesImport: true } } as never),
        ).rejects.toThrow(MSG);
        expect(mockPrisma.client.create).not.toHaveBeenCalled();
      });
    });

    it('F1: deep-merges the nested features.partnerApp so a partial PATCH keeps sibling flags', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'deoleo',
        internalName: 'Deoleo India',
        status: 'ACTIVE',
        onboardedAt: new Date('2025-01-01'),
        branding: {},
        features: { walletModule: true, partnerApp: { showSchemes: true, showInvoices: true, showWallet: true } },
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'deoleo',
        internalName: 'Deoleo India',
        status: 'ACTIVE',
        onboardedAt: new Date('2025-01-01'),
        branding: {},
        features: data.features,
      }));

      await service.updateClient(gifsy, 'deoleo', {
        features: { partnerApp: { showSchemes: false } } as never,
      });

      const written = mockPrisma.client.update.mock.calls[0][0].data.features;
      // Only showSchemes flips; the sibling partnerApp flags + walletModule survive.
      expect(written).toEqual({
        walletModule: true,
        partnerApp: { showSchemes: false, showInvoices: true, showWallet: true },
      });
    });

    // ── B2 (Bajaj prod go-live): behaviour flags via the SAME features PATCH path ──
    it('B2: a behaviour-flag PATCH merges ONE key and every other stored key survives (incl. nested partnerApp)', async () => {
      const stored = {
        walletModule: true,
        kycApprovalFlow: true,
        kycAddressProofWaiver: true,
        soDeclarationKyc: true,
        hubbleVoucherEnabled: false,
        partnerApp: { showLeaderboard: true },
        visibilityCaptureMode: 'PHOTO_APPROVAL',
      };
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: stored,
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features,
      }));

      const res = await service.updateClient(gifsy, 'bajaj', { features: { outletMasterGeo: true } });

      const written = mockPrisma.client.update.mock.calls[0][0].data.features;
      expect(written).toEqual({ ...stored, outletMasterGeo: true });
      // The response echoes BOTH behaviour flags + the effective partnerApp block.
      const feats = res.features as Record<string, unknown>;
      expect(feats.outletMasterGeo).toBe(true);
      expect(feats.soDeclarationKyc).toBe(true);
      expect(feats.partnerApp).toEqual({
        showSchemes: true, showInvoices: false, showWallet: true, showTeam: true, showLeaderboard: true,
      });
    });

    it('B2: a tenant that never set the behaviour flags projects them OFF (Deoleo-style blob unchanged)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: { walletModule: true, kycAddressProofWaiver: true },
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: { walletModule: true, kycAddressProofWaiver: true }, ...data,
      }));

      const res = await service.updateClient(gifsy, 'deoleo', { status: 'ACTIVE' });

      // A status-only PATCH never writes the features blob at all.
      expect(mockPrisma.client.update.mock.calls[0][0].data.features).toBeUndefined();
      const feats = res.features as Record<string, unknown>;
      expect(feats.outletMasterGeo).toBe(false);
      expect(feats.soDeclarationKyc).toBe(false);
    });

    it('B3: rejects a partnerApp PATCH with an unknown key or a non-boolean value (nothing written)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: {},
      });
      await expect(
        service.updateClient(gifsy, 'bajaj', { features: { partnerApp: { showRanks: true } } as never }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.updateClient(gifsy, 'bajaj', { features: { partnerApp: { showLeaderboard: 'true' } } as never }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.updateClient(gifsy, 'bajaj', { features: { partnerApp: [true] } as never }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.client.update).not.toHaveBeenCalled();
    });

    it('L3: a non-boolean value for a known module/behaviour flag → 400 (a string "false" would read as ON)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: {},
      });
      for (const features of [{ outletMasterGeo: 'false' }, { hubbleVoucherEnabled: 1 }, { walletModule: null }]) {
        await expect(
          service.updateClient(gifsy, 'bajaj', { features } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      await expect(
        service.createClient(gifsy, { slug: 'newco', internalName: 'N', features: { soDeclarationKyc: 'yes' } } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.client.update).not.toHaveBeenCalled();
      expect(mockPrisma.client.create).not.toHaveBeenCalled();
    });

    it('allowPayoutWithoutPan: PATCH merges ONE key, every other stored flag survives, response echoes it', async () => {
      const stored = {
        walletModule: true,
        outletMasterGeo: true,
        soDeclarationKyc: true,
        captureBankAtRedemption: true,
        partnerApp: { showLeaderboard: true },
        visibilityCaptureMode: 'PHOTO_APPROVAL',
      };
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: stored,
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features,
      }));

      const res = await service.updateClient(gifsy, 'bajaj', { features: { allowPayoutWithoutPan: true } });

      expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ ...stored, allowPayoutWithoutPan: true });
      const feats = res.features as Record<string, unknown>;
      expect(feats.allowPayoutWithoutPan).toBe(true);
      expect(feats.outletMasterGeo).toBe(true);
      expect(feats.soDeclarationKyc).toBe(true);
      expect(feats.captureBankAtRedemption).toBe(true);
    });

    it('allowPayoutWithoutPan: absent → projected OFF; a non-boolean value → 400 (nothing written)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: { walletModule: true },
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'deoleo', internalName: 'Deoleo India', status: 'ACTIVE', onboardedAt: new Date('2025-01-01'),
        branding: {}, features: { walletModule: true }, ...data,
      }));
      const res = await service.updateClient(gifsy, 'deoleo', { status: 'ACTIVE' });
      expect((res.features as Record<string, unknown>).allowPayoutWithoutPan).toBe(false);

      mockPrisma.client.update.mockClear();
      for (const v of ['true', 1, null]) {
        await expect(
          service.updateClient(gifsy, 'deoleo', { features: { allowPayoutWithoutPan: v } } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(mockPrisma.client.update).not.toHaveBeenCalled();
    });

    it('gifsyRejectFastTrack: PATCH merges + echoes it; absent → OFF; non-boolean → 400', async () => {
      const stored = { walletModule: true, multiLevelApproval: true };
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: stored,
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features ?? stored,
      }));
      const on = await service.updateClient(gifsy, 'bajaj', { features: { gifsyRejectFastTrack: true } });
      expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ ...stored, gifsyRejectFastTrack: true });
      expect((on.features as Record<string, unknown>).gifsyRejectFastTrack).toBe(true);

      const off = await service.updateClient(gifsy, 'bajaj', { status: 'ACTIVE' });
      expect((off.features as Record<string, unknown>).gifsyRejectFastTrack).toBe(false);

      mockPrisma.client.update.mockClear();
      for (const v of ['true', 1, null]) {
        await expect(
          service.updateClient(gifsy, 'bajaj', { features: { gifsyRejectFastTrack: v } } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(mockPrisma.client.update).not.toHaveBeenCalled();
    });

    it('teamBadgeSalesVsTarget (owner 2026-12-22): PATCH merges + echoes it; absent → OFF; non-boolean → 400', async () => {
      const stored = { walletModule: true };
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: stored,
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features ?? stored,
      }));
      const on = await service.updateClient(gifsy, 'bajaj', { features: { teamBadgeSalesVsTarget: true } } as never);
      expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ ...stored, teamBadgeSalesVsTarget: true });
      expect((on.features as Record<string, unknown>).teamBadgeSalesVsTarget).toBe(true);

      const off = await service.updateClient(gifsy, 'bajaj', { status: 'ACTIVE' });
      expect((off.features as Record<string, unknown>).teamBadgeSalesVsTarget).toBe(false);

      mockPrisma.client.update.mockClear();
      for (const v of ['true', 1, null]) {
        await expect(
          service.updateClient(gifsy, 'bajaj', { features: { teamBadgeSalesVsTarget: v } } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(mockPrisma.client.update).not.toHaveBeenCalled();
    });

    it('kycGovRegistrationDoc: PATCH merges + echoes it; absent → OFF; non-boolean → 400', async () => {
      const stored = { walletModule: true };
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: stored,
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features ?? stored,
      }));
      const on = await service.updateClient(gifsy, 'bajaj', { features: { kycGovRegistrationDoc: true } });
      expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ ...stored, kycGovRegistrationDoc: true });
      expect((on.features as Record<string, unknown>).kycGovRegistrationDoc).toBe(true);

      const off = await service.updateClient(gifsy, 'bajaj', { status: 'ACTIVE' });
      expect((off.features as Record<string, unknown>).kycGovRegistrationDoc).toBe(false);

      mockPrisma.client.update.mockClear();
      for (const v of ['true', 1, null]) {
        await expect(
          service.updateClient(gifsy, 'bajaj', { features: { kycGovRegistrationDoc: v } } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(mockPrisma.client.update).not.toHaveBeenCalled();
    });

    describe('scratch cards console switches (scratchCards / scratchOnly, F5)', () => {
      const mockTenant = (stored: Record<string, unknown>) => {
        mockPrisma.client.findFirst.mockResolvedValue({
          id: 'acme', internalName: 'Acme', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
          branding: {}, features: stored,
        });
        mockPrisma.client.update.mockImplementation(async ({ data }) => ({
          id: 'acme', internalName: 'Acme', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
          branding: {}, features: data.features ?? stored,
        }));
      };

      it('existing tenant (keys absent): projection shows both OFF, every other projected flag unchanged', async () => {
        const stored = { walletModule: true, helpVideos: true, partnerApp: { showLeaderboard: true } };
        mockTenant(stored);
        const res = await service.updateClient(gifsy, 'acme', { status: 'ACTIVE' });
        const feats = res.features as Record<string, unknown>;
        expect(feats.scratchCards).toBe(false);
        expect(feats.scratchOnly).toBe(false);
        expect(feats.walletModule).toBe(true);
        expect(feats.helpVideos).toBe(true);
        // Nothing about the stored blob is touched by a non-features PATCH.
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toBeUndefined();
      });

      it('scratchCards: PATCH merges ONE key (others survive) + echoes it', async () => {
        const stored = { walletModule: true, salesImport: true };
        mockTenant(stored);
        const on = await service.updateClient(gifsy, 'acme', { features: { scratchCards: true } });
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ ...stored, scratchCards: true });
        expect((on.features as Record<string, unknown>).scratchCards).toBe(true);
        expect((on.features as Record<string, unknown>).scratchOnly).toBe(false);
      });

      it('scratchOnly ON with scratchCards already ON → stored + echoed', async () => {
        const stored = { scratchCards: true };
        mockTenant(stored);
        mockScratchOnly.invalidate.mockClear();
        const res = await service.updateClient(gifsy, 'acme', { features: { scratchOnly: true } });
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ scratchCards: true, scratchOnly: true });
        expect((res.features as Record<string, unknown>).scratchOnly).toBe(true);
        // The API block switches on at once on this instance (scratch-only set answer for 'acme' = true).
        expect(mockScratchOnly.invalidate).toHaveBeenCalledWith('acme', true);
      });

      it('scratchOnly ON + scratchCards ON in the SAME PATCH → allowed', async () => {
        mockTenant({});
        await service.updateClient(gifsy, 'acme', { features: { scratchCards: true, scratchOnly: true } });
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ scratchCards: true, scratchOnly: true });
      });

      it('scratchOnly ON while scratchCards is OFF → 400 with a clear message, nothing written', async () => {
        mockTenant({ walletModule: true });
        await expect(
          service.updateClient(gifsy, 'acme', { features: { scratchOnly: true } }),
        ).rejects.toThrow(/Scratch cards module/);
        await expect(
          service.updateClient(gifsy, 'acme', { features: { scratchOnly: true, scratchCards: false } }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(mockPrisma.client.update).not.toHaveBeenCalled();
      });

      it('scratchCards OFF while scratchOnly is ON → 400 (turn scratch-only off first), nothing written', async () => {
        mockTenant({ scratchCards: true, scratchOnly: true });
        await expect(
          service.updateClient(gifsy, 'acme', { features: { scratchCards: false } }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(mockPrisma.client.update).not.toHaveBeenCalled();
        // Turning both off together is fine.
        await service.updateClient(gifsy, 'acme', { features: { scratchCards: false, scratchOnly: false } });
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ scratchCards: false, scratchOnly: false });
      });

      it('an unrelated PATCH is never blocked by the scratch rule', async () => {
        // Even a (hypothetical) inconsistent stored blob does not block other edits.
        mockTenant({ scratchOnly: true });
        await service.updateClient(gifsy, 'acme', { features: { walletModule: true } });
        expect(mockPrisma.client.update).toHaveBeenCalled();
      });

      it('non-boolean values (string "false", 1, null) → 400, nothing written', async () => {
        mockTenant({ scratchCards: true });
        for (const key of ['scratchCards', 'scratchOnly']) {
          for (const v of ['false', 'true', 1, null]) {
            await expect(
              service.updateClient(gifsy, 'acme', { features: { [key]: v } } as never),
            ).rejects.toBeInstanceOf(BadRequestException);
          }
        }
        expect(mockPrisma.client.update).not.toHaveBeenCalled();
      });

      it('scratchHideTier (owner 2026-12-07): absent ⇒ OFF for every tenant; PATCH merges ONE key + echoes it; non-boolean → 400; audited', async () => {
        const stored = { scratchCards: true, walletModule: true };
        mockTenant(stored);
        const off = await service.updateClient(gifsy, 'acme', { status: 'ACTIVE' });
        expect((off.features as Record<string, unknown>).scratchHideTier).toBe(false);
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toBeUndefined(); // nothing switched on by itself
        mockPrisma.client.update.mockClear();
        mockPrisma.auditLog.create.mockResolvedValue({});
        const on = await service.updateClient(gifsy, 'acme', { features: { scratchHideTier: true } });
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ ...stored, scratchHideTier: true });
        expect((on.features as Record<string, unknown>).scratchHideTier).toBe(true);
        expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ entityType: 'ClientFeatures', oldValues: { scratchHideTier: null }, newValues: { scratchHideTier: true } }),
          }),
        );
        for (const v of ['true', 1, null]) {
          await expect(service.updateClient(gifsy, 'acme', { features: { scratchHideTier: v } } as never)).rejects.toBeInstanceOf(BadRequestException);
        }
      });

      it('scratchOutletMapping (owner 2026-12-07): absent ⇒ OFF; PATCH merges ONE key + echoes it; non-boolean → 400; audited', async () => {
        const stored = { scratchCards: true };
        mockTenant(stored);
        const off = await service.updateClient(gifsy, 'acme', { status: 'ACTIVE' });
        expect((off.features as Record<string, unknown>).scratchOutletMapping).toBe(false);
        mockPrisma.client.update.mockClear();
        mockPrisma.auditLog.create.mockResolvedValue({});
        const on = await service.updateClient(gifsy, 'acme', { features: { scratchOutletMapping: true } });
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ ...stored, scratchOutletMapping: true });
        expect((on.features as Record<string, unknown>).scratchOutletMapping).toBe(true);
        expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ entityType: 'ClientFeatures', oldValues: { scratchOutletMapping: null }, newValues: { scratchOutletMapping: true } }),
          }),
        );
        for (const v of ['true', 1, null]) {
          await expect(service.updateClient(gifsy, 'acme', { features: { scratchOutletMapping: v } } as never)).rejects.toBeInstanceOf(BadRequestException);
        }
      });

      it('scratchOneRedemptionPerOutlet (owner 2026-12-15): absent ⇒ OFF; PATCH merges ONE key + echoes it; OFF again audited; non-boolean → 400', async () => {
        const stored = { scratchCards: true, scratchHideTier: true };
        mockTenant(stored);
        const off = await service.updateClient(gifsy, 'acme', { status: 'ACTIVE' });
        expect((off.features as Record<string, unknown>).scratchOneRedemptionPerOutlet).toBe(false);
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toBeUndefined(); // never switched on by itself
        mockPrisma.client.update.mockClear();
        mockPrisma.auditLog.create.mockResolvedValue({});
        const on = await service.updateClient(gifsy, 'acme', { features: { scratchOneRedemptionPerOutlet: true } });
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ ...stored, scratchOneRedemptionPerOutlet: true });
        expect((on.features as Record<string, unknown>).scratchOneRedemptionPerOutlet).toBe(true);
        expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ entityType: 'ClientFeatures', oldValues: { scratchOneRedemptionPerOutlet: null }, newValues: { scratchOneRedemptionPerOutlet: true } }),
          }),
        );
        mockTenant({ ...stored, scratchOneRedemptionPerOutlet: true });
        mockPrisma.auditLog.create.mockClear();
        await service.updateClient(gifsy, 'acme', { features: { scratchOneRedemptionPerOutlet: false } });
        expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ entityType: 'ClientFeatures', oldValues: { scratchOneRedemptionPerOutlet: true }, newValues: { scratchOneRedemptionPerOutlet: false } }),
          }),
        );
        for (const v of ['true', 1, null]) {
          await expect(service.updateClient(gifsy, 'acme', { features: { scratchOneRedemptionPerOutlet: v } } as never)).rejects.toBeInstanceOf(BadRequestException);
        }
      });

      it('scratchFreeOutletName (owner 2026-12-16): absent ⇒ OFF; PATCH merges ONE key + echoes it; OFF again audited; non-boolean → 400', async () => {
        const stored = { scratchCards: true, scratchHideTier: true };
        mockTenant(stored);
        const off = await service.updateClient(gifsy, 'acme', { status: 'ACTIVE' });
        expect((off.features as Record<string, unknown>).scratchFreeOutletName).toBe(false);
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toBeUndefined(); // never switched on by itself
        mockPrisma.client.update.mockClear();
        mockPrisma.auditLog.create.mockResolvedValue({});
        const on = await service.updateClient(gifsy, 'acme', { features: { scratchFreeOutletName: true } });
        expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ ...stored, scratchFreeOutletName: true });
        expect((on.features as Record<string, unknown>).scratchFreeOutletName).toBe(true);
        expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ entityType: 'ClientFeatures', oldValues: { scratchFreeOutletName: null }, newValues: { scratchFreeOutletName: true } }),
          }),
        );
        mockTenant({ ...stored, scratchFreeOutletName: true });
        mockPrisma.auditLog.create.mockClear();
        await service.updateClient(gifsy, 'acme', { features: { scratchFreeOutletName: false } });
        expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ entityType: 'ClientFeatures', oldValues: { scratchFreeOutletName: true }, newValues: { scratchFreeOutletName: false } }),
          }),
        );
        for (const v of ['true', 1, null]) {
          await expect(service.updateClient(gifsy, 'acme', { features: { scratchFreeOutletName: v } } as never)).rejects.toBeInstanceOf(BadRequestException);
        }
      });

      it('scratchHideTier OFF→ON while a campaign template uses the club variable → 400 naming the campaigns; nothing written', async () => {
        mockTenant({ scratchCards: true });
        mockPrisma.scratchCampaign.findMany.mockResolvedValueOnce([
          { name: 'Diwali', code: 'DIW', settings: { whatsapp: { link: { templateName: 'sc', bodyVars: ['club', 'link'] } } } },
          { name: 'Holi', code: 'HOL', settings: { whatsapp: { link: { templateName: 'sc', bodyVars: ['link'] } } } },
        ] as never);
        const err = await service.updateClient(gifsy, 'acme', { features: { scratchHideTier: true } }).catch((e) => e);
        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.message).toMatch(/was not switched on: .*club \(tier\) variable — Diwali \(DIW\)\. Remove the club variable/);
        expect(err.message).not.toContain('Holi');
        expect(mockPrisma.scratchCampaign.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { clientId: 'acme' } }));
        expect(mockPrisma.client.update).not.toHaveBeenCalled();
      });

      it('the template check runs only on OFF→ON (already ON, OFF, or an unrelated PATCH read nothing)', async () => {
        mockTenant({ scratchCards: true, scratchHideTier: true });
        await service.updateClient(gifsy, 'acme', { features: { scratchHideTier: true } });
        await service.updateClient(gifsy, 'acme', { features: { scratchHideTier: false } });
        await service.updateClient(gifsy, 'acme', { features: { walletModule: true } });
        expect(mockPrisma.scratchCampaign.findMany).not.toHaveBeenCalled();
      });

      it('create: scratchOnly without scratchCards → 400; a string flag → 400; nothing created', async () => {
        await expect(
          service.createClient(gifsy, { slug: 'newco', internalName: 'N', features: { scratchOnly: true } } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
          service.createClient(gifsy, { slug: 'newco', internalName: 'N', features: { scratchCards: 'false' } } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(mockPrisma.client.create).not.toHaveBeenCalled();
      });

      // Spin the Wheel (SPIN-WHEEL-MODULE-PLAN.md §14.6): judged on the MERGED result, on update and on create.
      describe('spinWheel / spinOnly', () => {
        const on = (...keys: string[]) => Object.fromEntries(keys.map((k) => [k, true]));
        const ALL = ['scratchCards', 'scratchOnly', 'spinWheel', 'spinOnly'];
        const combos = Array.from({ length: 16 }, (_, i) => ALL.filter((_k, b) => i & (1 << b)));
        const allowed = (c: string[]) =>
          (!c.includes('scratchOnly') || c.includes('scratchCards')) &&
          (!c.includes('spinOnly') || (c.includes('spinWheel') && !c.includes('scratchCards') && !c.includes('scratchOnly')));

        it.each(combos.map((c) => [c.join(' + ') || 'all off', c] as const))('update, all four sent together: %s', async (_l, c) => {
          mockTenant({});
          const features = { ...Object.fromEntries(ALL.map((k) => [k, false])), ...on(...c) };
          const p = service.updateClient(gifsy, 'acme', { features } as never);
          if (allowed(c)) {
            expect((await p).features).toMatchObject(features);
          } else {
            await expect(p).rejects.toBeInstanceOf(BadRequestException);
            expect(mockPrisma.client.update).not.toHaveBeenCalled();
          }
        });

        it.each(combos.filter((c) => !allowed(c)).map((c) => [c.join(' + '), c] as const))('create refuses %s', async (_l, c) => {
          await expect(
            service.createClient(gifsy, { slug: 'newco', internalName: 'N', features: on(...c) } as never),
          ).rejects.toBeInstanceOf(BadRequestException);
          expect(mockPrisma.client.create).not.toHaveBeenCalled();
        });

        it.each([
          ['wheel-only without the module', {}, on('spinOnly'), /Spin the Wheel module/],
          ['module off while wheel-only is on', on('spinWheel', 'spinOnly'), { spinWheel: false }, /Spin the Wheel module/],
          ['scratch cards on for a wheel-only client', on('spinWheel', 'spinOnly'), on('scratchCards'), /cannot be combined/],
          ['wheel-only on for a scratch client', on('scratchCards', 'spinWheel'), on('spinOnly'), /cannot be combined/],
          ['wheel-only on for a scratch-only client', on('scratchCards', 'scratchOnly', 'spinWheel'), on('spinOnly'), /cannot be combined/],
        ])('merged result: %s → 400 with a clear message, nothing written', async (_l, stored, patch, message) => {
          mockTenant(stored);
          await expect(service.updateClient(gifsy, 'acme', { features: patch } as never)).rejects.toThrow(message);
          expect(mockPrisma.client.update).not.toHaveBeenCalled();
        });

        it('scratch-only client + the wheel: one key merged, others survive, the API block learns it at once', async () => {
          mockTenant(on('scratchCards', 'scratchOnly'));
          mockScratchOnly.invalidate.mockClear();
          const res = await service.updateClient(gifsy, 'acme', { features: { spinWheel: true } } as never);
          expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual(on('scratchCards', 'scratchOnly', 'spinWheel'));
          expect(res.features).toMatchObject({ spinWheel: true, spinOnly: false });
          expect(mockScratchOnly.invalidate).toHaveBeenCalledWith('acme', true, { spinWheel: true, spinOnly: false });
        });

        it('wheel-only client: the API block learns it at once; switching both off clears it', async () => {
          mockTenant({});
          await service.updateClient(gifsy, 'acme', { features: on('spinWheel', 'spinOnly') } as never);
          expect(mockScratchOnly.invalidate).toHaveBeenLastCalledWith('acme', false, { spinWheel: true, spinOnly: true });
          mockTenant(on('spinWheel', 'spinOnly'));
          await service.updateClient(gifsy, 'acme', { features: { spinWheel: false, spinOnly: false } } as never);
          expect(mockScratchOnly.invalidate).toHaveBeenLastCalledWith('acme', false);
        });

        it('existing client: both echo OFF, nothing stored; an unrelated PATCH is never blocked; non-booleans → 400', async () => {
          mockTenant({ walletModule: true });
          const res = await service.updateClient(gifsy, 'acme', { status: 'ACTIVE' });
          expect(res.features).toMatchObject({ spinWheel: false, spinOnly: false });
          expect(mockPrisma.client.update.mock.calls[0][0].data.features).toBeUndefined();
          mockTenant(on('spinOnly')); // inconsistent by a direct DB edit
          await service.updateClient(gifsy, 'acme', { features: { walletModule: false } });
          for (const k of ['spinWheel', 'spinOnly']) {
            for (const v of ['true', 1, null]) {
              await expect(service.updateClient(gifsy, 'acme', { features: { [k]: v } } as never)).rejects.toBeInstanceOf(BadRequestException);
            }
          }
        });
      });
    });

    it('requireLocation (location gate): PATCH merges + echoes it; absent → ON (default since 2026-11-21); explicit false → OFF; non-boolean → 400', async () => {
      const stored = { walletModule: true, outletMasterGeo: true };
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: stored,
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features ?? stored,
      }));
      // Absent key → the console projection shows ON (default ON for every tenant).
      const absent = await service.updateClient(gifsy, 'bajaj', { status: 'ACTIVE' });
      expect((absent.features as Record<string, unknown>).requireLocation).toBe(true);

      // Emergency off → an EXPLICIT false is stored (merged, every other flag kept) and echoed as OFF.
      mockPrisma.client.update.mockClear();
      const off = await service.updateClient(gifsy, 'bajaj', { features: { requireLocation: false } });
      expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ ...stored, requireLocation: false });
      expect((off.features as Record<string, unknown>).requireLocation).toBe(false);

      mockPrisma.client.update.mockClear();
      const on = await service.updateClient(gifsy, 'bajaj', { features: { requireLocation: true } });
      expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ ...stored, requireLocation: true });
      expect((on.features as Record<string, unknown>).requireLocation).toBe(true);

      mockPrisma.client.update.mockClear();
      for (const v of ['true', 1, null]) {
        await expect(
          service.updateClient(gifsy, 'bajaj', { features: { requireLocation: v } } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(mockPrisma.client.update).not.toHaveBeenCalled();
    });

    // ── Feature-change audit trail (log-only) ───────────────────────────────────
    const bajajRow = (features: Record<string, unknown>) => ({
      id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
      branding: {}, features,
    });

    it('AUDIT: switching allowPayoutWithoutPan ON writes ONE AuditLog row (actor, slug, before→after)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(bajajRow({ walletModule: true, soDeclarationKyc: true }));
      mockPrisma.client.update.mockImplementation(async ({ data }) => bajajRow(data.features));
      mockPrisma.auditLog.create.mockResolvedValue({});

      await service.updateClient(gifsy, 'bajaj', { features: { allowPayoutWithoutPan: true } });

      expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(1);
      expect(mockPrisma.auditLog.create.mock.calls[0][0]).toEqual({
        data: {
          actorId: 'admin1',
          action: 'UPDATE',
          entityType: 'ClientFeatures',
          entityId: 'bajaj',
          oldValues: { allowPayoutWithoutPan: null },
          newValues: { allowPayoutWithoutPan: true },
          metadata: { slug: 'bajaj', changedKeys: ['allowPayoutWithoutPan'], actorRole: 'GIFSY_ADMIN' },
        },
      });
    });

    it('AUDIT 2026-11-21 #6: the FIRST requireLocation emergency off records the effective before (true — default ON), not null', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(bajajRow({ walletModule: true }));
      mockPrisma.client.update.mockImplementation(async ({ data }) => bajajRow(data.features));
      mockPrisma.auditLog.create.mockResolvedValue({});
      await service.updateClient(gifsy, 'bajaj', { features: { requireLocation: false } });
      const { oldValues, newValues, metadata } = mockPrisma.auditLog.create.mock.calls[0][0].data;
      expect(oldValues).toEqual({ requireLocation: true });
      expect(newValues).toEqual({ requireLocation: false });
      expect(metadata).toMatchObject({ changedKeys: ['requireLocation'], requireLocationBefore: 'default ON (no stored value)' });

      // A later switch with a STORED value records it as stored (no default note).
      mockPrisma.auditLog.create.mockClear();
      mockPrisma.client.findFirst.mockResolvedValue(bajajRow({ requireLocation: false }));
      await service.updateClient(gifsy, 'bajaj', { features: { requireLocation: true } });
      const second = mockPrisma.auditLog.create.mock.calls[0][0].data;
      expect(second.oldValues).toEqual({ requireLocation: false });
      expect(second.metadata).not.toHaveProperty('requireLocationBefore');
    });

    it('AUDIT: generic — a module toggle OFF and a nested partnerApp key are each logged per key', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(bajajRow({ walletModule: true, partnerApp: { showTeam: true } }));
      mockPrisma.client.update.mockImplementation(async ({ data }) => bajajRow(data.features));
      mockPrisma.auditLog.create.mockResolvedValue({});

      await service.updateClient(gifsy, 'bajaj', {
        features: { walletModule: false, partnerApp: { showLeaderboard: true } } as never,
      });

      const { oldValues, newValues, metadata } = mockPrisma.auditLog.create.mock.calls[0][0].data;
      expect(oldValues).toEqual({ walletModule: true, 'partnerApp.showLeaderboard': null });
      expect(newValues).toEqual({ walletModule: false, 'partnerApp.showLeaderboard': true });
      expect(metadata.changedKeys.sort()).toEqual(['partnerApp.showLeaderboard', 'walletModule']);
    });

    it('AUDIT: no row when nothing actually changed, or the PATCH carries no features', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(bajajRow({ allowPayoutWithoutPan: true }));
      mockPrisma.client.update.mockImplementation(async ({ data }) => bajajRow(data.features ?? { allowPayoutWithoutPan: true }));
      await service.updateClient(gifsy, 'bajaj', { features: { allowPayoutWithoutPan: true } });
      await service.updateClient(gifsy, 'bajaj', { status: 'ACTIVE' });
      expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('AUDIT: a failed audit write never fails the PATCH (log-only)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(bajajRow({}));
      mockPrisma.client.update.mockImplementation(async ({ data }) => bajajRow(data.features));
      mockPrisma.auditLog.create.mockRejectedValue(new Error('db down'));
      const res = await service.updateClient(gifsy, 'bajaj', { features: { allowPayoutWithoutPan: true } });
      expect((res.features as Record<string, unknown>).allowPayoutWithoutPan).toBe(true);
    });

    it('AUDIT (16): before/after come from the row LOCKED inside the update tx (a concurrent PATCH that landed after the pre-read is respected)', async () => {
      // Pre-read sees {} but by the time the lock is taken another PATCH has set walletModule=true.
      mockPrisma.client.findFirst
        .mockResolvedValueOnce(bajajRow({}))
        .mockResolvedValueOnce(bajajRow({ walletModule: true }));
      mockPrisma.client.update.mockImplementation(async ({ data }) => bajajRow(data.features));
      mockPrisma.auditLog.create.mockResolvedValue({});

      await service.updateClient(gifsy, 'bajaj', { features: { allowPayoutWithoutPan: true } });

      expect(mockPrisma.$transaction).toHaveBeenCalled();
      expect(mockPrisma.$executeRaw).toHaveBeenCalled(); // SELECT … FOR UPDATE
      // the concurrent key survives the merge …
      expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({ walletModule: true, allowPayoutWithoutPan: true });
      // … and the audit shows ONLY this PATCH's change
      const { oldValues, newValues } = mockPrisma.auditLog.create.mock.calls[0][0].data;
      expect(oldValues).toEqual({ allowPayoutWithoutPan: null });
      expect(newValues).toEqual({ allowPayoutWithoutPan: true });
    });

    it('AUDIT (13): createClient writes one AuditLog row with the initial features', async () => {
      mockPrisma.client.create.mockImplementation(async ({ data }) => ({
        id: data.id, internalName: data.internalName, status: 'ONBOARDING', onboardedAt: new Date(), branding: {}, features: data.features,
      }));
      mockPrisma.auditLog.create.mockResolvedValue({});
      mockPrisma.client.findUnique.mockResolvedValue(null);
      mockPrisma.client.findMany.mockResolvedValue([]);
      mockPrisma.outletType.findMany.mockResolvedValue([]);
      mockPrisma.clientDomain.findFirst.mockResolvedValue(null);
      await service.createClient(gifsy, { slug: 'newco', internalName: 'NewCo', features: { walletModule: true, allowPayoutWithoutPan: true } } as never);
      const call = mockPrisma.auditLog.create.mock.calls.find((c) => c[0].data.entityType === 'ClientFeatures');
      expect(call).toBeDefined();
      expect(call![0].data).toMatchObject({
        actorId: 'admin1',
        action: 'CREATE',
        entityId: 'newco',
        newValues: { walletModule: true, allowPayoutWithoutPan: true },
        metadata: { slug: 'newco', actorRole: 'GIFSY_ADMIN' },
      });
    });

    it('diffFeatureKeys: only changed keys, absent ↔ null, nested partnerApp per sub-key', () => {
      expect(diffFeatureKeys({ a: true, b: 1, partnerApp: { x: true } }, { a: true, b: 2, c: false, partnerApp: { x: false, y: true } }))
        .toEqual({
          b: { before: 1, after: 2 },
          c: { before: null, after: false },
          'partnerApp.x': { before: true, after: false },
          'partnerApp.y': { before: null, after: true },
        });
      expect(diffFeatureKeys({ a: true }, { a: true })).toEqual({});
    });

    it('B3: a partial partnerApp PATCH (showLeaderboard only) keeps the stored sibling tab keys', async () => {
      mockPrisma.client.findFirst.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: { walletModule: true, partnerApp: { showTeam: false } },
      });
      mockPrisma.client.update.mockImplementation(async ({ data }) => ({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: data.features,
      }));

      const res = await service.updateClient(gifsy, 'bajaj', { features: { partnerApp: { showLeaderboard: true } } as never });

      expect(mockPrisma.client.update.mock.calls[0][0].data.features).toEqual({
        walletModule: true,
        partnerApp: { showTeam: false, showLeaderboard: true },
      });
      expect((res.features as unknown as { partnerApp: Record<string, boolean> }).partnerApp).toEqual({
        showSchemes: true, showInvoices: false, showWallet: true, showTeam: false, showLeaderboard: true,
      });
    });
  });

  describe('getOverview', () => {
    it('throws Forbidden for non-GIFSY callers', async () => {
      await expect(service.getOverview(partner)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('tallies status counts and projects module-on counts across all tenants', async () => {
      mockPrisma.client.findMany.mockResolvedValue([
        {
          id: 'deoleo',
          internalName: 'Deoleo India',
          status: 'ACTIVE',
          onboardedAt: new Date('2025-01-01'),
          branding: { displayName: 'Deoleo', primaryColor: '#16a34a' },
          features: { visibilityInvoiceModule: true, kycApprovalFlow: true, walletModule: true, salesTeamApp: false, referralModule: false },
        },
        {
          id: 'clientb',
          internalName: 'Client B',
          status: 'ONBOARDING',
          onboardedAt: new Date('2026-06-01'),
          branding: {},
          features: {},
        },
        {
          id: 'old',
          internalName: 'Old Co',
          status: 'INACTIVE',
          onboardedAt: new Date('2024-01-01'),
          branding: {},
          features: {},
        },
      ]);

      const result = await service.getOverview(gifsy);

      expect(result.totalClients).toBe(3);
      expect(result.active).toBe(1);
      expect(result.onboarding).toBe(1);
      expect(result.inactive).toBe(1);
      expect(result.clients).toHaveLength(3);

      const deoleo = result.clients.find((c) => c.slug === 'deoleo')!;
      expect(deoleo.displayName).toBe('Deoleo');
      expect(deoleo.primaryColor).toBe('#16a34a');
      expect(deoleo.enabledFeatureCount).toBe(3); // visibility + kyc + wallet
      expect(deoleo.moduleCount).toBe(5);

      // Empty-blob tenant falls back to internalName + grey + zero modules.
      const clientb = result.clients.find((c) => c.slug === 'clientb')!;
      expect(clientb.displayName).toBe('Client B');
      expect(clientb.primaryColor).toBe('#6b7280');
      expect(clientb.enabledFeatureCount).toBe(0);
    });
  });

  describe('getClientDetail', () => {
    it('throws Forbidden for non-GIFSY callers', async () => {
      await expect(service.getClientDetail(partner, 'deoleo')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('throws NotFound when the slug has no client row', async () => {
      mockPrisma.client.findUnique.mockResolvedValue(null);
      await expect(service.getClientDetail(gifsy, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('B2/B3: projects the behaviour flags + the EFFECTIVE partnerApp (runtime defaults when unset)', async () => {
      mockPrisma.client.findUnique.mockResolvedValue({
        id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
        branding: {}, features: { outletMasterGeo: true, partnerApp: { showLeaderboard: true } },
        approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
      });
      mockPrisma.clientDomain.findMany.mockResolvedValue([]);

      const detail = await service.getClientDetail(gifsy, 'bajaj');

      expect(detail.features.outletMasterGeo).toBe(true);
      expect(detail.features.soDeclarationKyc).toBe(false);
      // Unset keys resolve to the partner shell's runtime defaults (FE DEFAULT_CLIENT_CONFIG).
      expect(detail.features.partnerApp).toEqual({
        showSchemes: true, showInvoices: false, showWallet: true, showTeam: true, showLeaderboard: true,
      });
    });

    it('projects the JSON config blocks into a full ClientConfig-shaped detail', async () => {
      mockPrisma.client.findUnique.mockResolvedValue({
        id: 'deoleo',
        internalName: 'Deoleo India Pvt. Ltd.',
        status: 'ACTIVE',
        onboardedAt: new Date('2025-01-01'),
        branding: { displayName: 'Deoleo India', primaryColor: '#16a34a', supportEmail: 'help@deoleo.in', productBrands: ['Figaro'] },
        features: { visibilityInvoiceModule: true, walletModule: true, partnerApp: { showWallet: true, showLeaderboard: false } },
        approvalHierarchy: { levels: [{ roleKey: 'L1' }], requireGifsyFinalApproval: true },
        notifications: { whatsappSenderId: '91X', smsSenderId: 'DEOLEO', templateIds: { otpVerification: 'deoleo_otp' } },
        invoicing: { sellerGstin: '19AABCT1234A1ZX', invoicePrefix: 'TGSL-VIS' },
        wallet: { defaultHoldingPeriodDays: 30, minRedemptionAmount: 500, redemptionModes: ['UPI', 'NEFT'] },
      });

      const detail = await service.getClientDetail(gifsy, 'deoleo');

      expect(detail.slug).toBe('deoleo');
      expect(detail.branding.displayName).toBe('Deoleo India');
      expect(detail.branding.productBrands).toEqual(['Figaro']);
      expect(detail.features.visibilityInvoiceModule).toBe(true);
      expect(detail.features.referralModule).toBe(false); // missing flag → false
      expect(detail.features.partnerApp.showWallet).toBe(true);
      expect(detail.features.partnerApp.showSchemes).toBe(true); // default-on
      expect(detail.approvalHierarchy.levels).toHaveLength(1);
      expect(detail.notifications.templateIds.otpVerification).toBe('deoleo_otp');
      expect(detail.notifications.templateIds.kycApproved).toBe(''); // missing → empty
      // msg91AuthKey is never present on the detail payload.
      expect((detail.notifications as Record<string, unknown>).msg91AuthKey).toBeUndefined();
      expect(detail.invoicing.sellerLegalName).toBe('Tech Gifsy Solutions Limited');
      expect(detail.wallet.redemptionModes).toEqual(['UPI', 'NEFT']);
      expect(detail.wallet.pointsExpiryDays).toBeNull();
    });

    it('maps legacy private-bucket branding URLs to the public route; Deoleo static paths unchanged', async () => {
      const prev = process.env.GCS_BUCKET;
      delete process.env.GCS_BUCKET;
      try {
        const LOGO = 'branding/bajaj/2026-11/5d3daa20-92f7-4ff8-8d2e-8ff59a429201-bajaj-logo.png';
        mockPrisma.client.findUnique.mockResolvedValue({
          id: 'bajaj', internalName: 'Bajaj', status: 'ACTIVE', onboardedAt: new Date('2026-01-01'),
          branding: {
            logoUrl: `https://storage.googleapis.com/gifsy-platform-files/${LOGO}`,
            wordmarkWhiteUrl: '/brand/deoleo-wordmark-white.png',
            faviconUrl: '/favicons/deoleo.ico',
          },
          features: {}, approvalHierarchy: {}, notifications: {}, invoicing: {}, wallet: {},
        });
        mockPrisma.clientDomain.findMany.mockResolvedValue([]);
        const detail = await service.getClientDetail(gifsy, 'bajaj');
        expect(detail.branding.logoUrl).toBe(`/api/public/branding-assets?key=${encodeURIComponent(LOGO)}`);
        expect(detail.branding.wordmarkWhiteUrl).toBe('/brand/deoleo-wordmark-white.png');
        expect(detail.branding.wordmarkColorUrl).toBe('');
        expect(detail.branding.faviconUrl).toBe('/favicons/deoleo.ico');
      } finally {
        if (prev === undefined) delete process.env.GCS_BUCKET;
        else process.env.GCS_BUCKET = prev;
      }
    });

    it('returns a complete shape even when every config blob is empty', async () => {
      mockPrisma.client.findUnique.mockResolvedValue({
        id: 'fresh',
        internalName: 'Fresh Co',
        status: 'ONBOARDING',
        onboardedAt: new Date('2026-06-01'),
        branding: {},
        features: {},
        approvalHierarchy: {},
        notifications: {},
        invoicing: {},
        wallet: {},
      });

      const detail = await service.getClientDetail(gifsy, 'fresh');
      expect(detail.branding.displayName).toBe('Fresh Co'); // falls back to internalName
      expect(detail.branding.primaryColor).toBe('#6b7280');
      expect(detail.partnerClasses).toEqual([]);
      expect(detail.approvalHierarchy.levels).toEqual([]);
      expect(detail.wallet.pointsToRupeeRatio).toBe(1);
    });
  });

  describe('getOutletTypeConfigs', () => {
    it('throws Forbidden for non-GIFSY callers', async () => {
      await expect(service.getOutletTypeConfigs(partner, 'deoleo')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('returns all-default flags when no config row exists', async () => {
      mockPrisma.outletType.findMany.mockResolvedValue([{ id: 'ot1', code: 'RETAILER', name: 'Retailer' }]);
      mockPrisma.outletTypeClientConfig.findMany.mockResolvedValue([]);
      const result = await service.getOutletTypeConfigs(gifsy, 'deoleo');
      expect(result).toEqual([
        {
          clientId: 'deoleo',
          outletTypeCode: 'RETAILER',
          outletTypeName: 'Retailer',
          isEnabled: true,
          displayName: null,
          loyaltyEnabled: true,
          schemesEnabled: true,
          visibilityEnabled: true,
          payoutsEnabled: true,
          leaderboardEnabled: true,
          targetsEnabled: true,
          kycRequired: true,
          salesAssistedRedeemEnabled: false, // RETAILER → preserve-today default (wholesalers only)
          kycPolicy: 'STANDARD', // Sub-Stockist KYC (SUBSTOCKIST-KYC.md §2): default
        },
      ]);
    });

    it('overlays the stored row when present', async () => {
      mockPrisma.outletType.findMany.mockResolvedValue([{ id: 'ot1', code: 'RETAILER', name: 'Retailer' }]);
      mockPrisma.outletTypeClientConfig.findMany.mockResolvedValue([
        { outletTypeId: 'ot1', isEnabled: false, displayName: 'Shops', loyaltyEnabled: false },
      ]);
      const [cfg] = await service.getOutletTypeConfigs(gifsy, 'deoleo');
      expect(cfg.isEnabled).toBe(false);
      expect(cfg.displayName).toBe('Shops');
      expect(cfg.loyaltyEnabled).toBe(false);
      expect(cfg.schemesEnabled).toBe(true); // not in row → default
    });

    it('salesAssistedRedeemEnabled: unset → WHOLESALER effective TRUE, others FALSE (preserve-today)', async () => {
      mockPrisma.outletType.findMany.mockResolvedValue([
        { id: 'ot1', code: 'WHOLESALER', name: 'Wholesaler' },
        { id: 'ot2', code: 'SSS', name: 'SSS' },
      ]);
      mockPrisma.outletTypeClientConfig.findMany.mockResolvedValue([]);
      const res = await service.getOutletTypeConfigs(gifsy, 'deoleo');
      expect(res.find((c) => c.outletTypeCode === 'WHOLESALER')!.salesAssistedRedeemEnabled).toBe(true);
      expect(res.find((c) => c.outletTypeCode === 'SSS')!.salesAssistedRedeemEnabled).toBe(false);
    });

    it('salesAssistedRedeemEnabled: an explicit stored value wins over the default', async () => {
      mockPrisma.outletType.findMany.mockResolvedValue([{ id: 'ot1', code: 'SSS', name: 'SSS' }]);
      mockPrisma.outletTypeClientConfig.findMany.mockResolvedValue([
        { outletTypeId: 'ot1', salesAssistedRedeemEnabled: true },
      ]);
      const [cfg] = await service.getOutletTypeConfigs(gifsy, 'deoleo');
      expect(cfg.salesAssistedRedeemEnabled).toBe(true); // explicit true wins for a non-wholesaler
    });
  });

  describe('updateOutletTypeConfig', () => {
    it('throws Forbidden for non-GIFSY callers', async () => {
      await expect(
        service.updateOutletTypeConfig(partner, 'deoleo', 'RETAILER', {}),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('throws NotFound when the outlet type code is unknown', async () => {
      mockPrisma.outletType.findFirst.mockResolvedValue(null);
      await expect(
        service.updateOutletTypeConfig(gifsy, 'deoleo', 'NOPE', {}),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('upserts only the fields supplied in the body', async () => {
      mockPrisma.outletType.findFirst.mockResolvedValue({ id: 'ot1', code: 'RETAILER', name: 'Retailer' });
      mockPrisma.outletTypeClientConfig.upsert.mockResolvedValue({
        clientId: 'deoleo',
        isEnabled: true,
        displayName: null,
        loyaltyEnabled: false,
        schemesEnabled: true,
        visibilityEnabled: true,
        payoutsEnabled: true,
        leaderboardEnabled: true,
        targetsEnabled: true,
        kycRequired: true,
      });

      await service.updateOutletTypeConfig(gifsy, 'deoleo', 'RETAILER', { loyaltyEnabled: false });

      const call = mockPrisma.outletTypeClientConfig.upsert.mock.calls[0][0];
      // Only loyaltyEnabled is in the update set.
      expect(call.update).toEqual({ loyaltyEnabled: false });
      // create overlays the supplied field onto the all-true defaults.
      expect(call.create).toEqual({
        clientId: 'deoleo',
        outletTypeId: 'ot1',
        isEnabled: true,
        displayName: null,
        loyaltyEnabled: false,
        schemesEnabled: true,
        visibilityEnabled: true,
        payoutsEnabled: true,
        leaderboardEnabled: true,
        targetsEnabled: true,
        kycRequired: true,
      });
      expect(call.where).toEqual({
        clientId_outletTypeId: { clientId: 'deoleo', outletTypeId: 'ot1' },
      });
    });

    it('persists salesAssistedRedeemEnabled to BOTH the update and create sets when supplied', async () => {
      mockPrisma.outletType.findFirst.mockResolvedValue({ id: 'ot1', code: 'SSS', name: 'SSS' });
      mockPrisma.outletTypeClientConfig.upsert.mockResolvedValue({
        clientId: 'deoleo', outletTypeId: 'ot1', isEnabled: true, displayName: null,
        loyaltyEnabled: true, schemesEnabled: true, visibilityEnabled: true, payoutsEnabled: true,
        leaderboardEnabled: true, targetsEnabled: true, kycRequired: true, salesAssistedRedeemEnabled: true,
      });
      await service.updateOutletTypeConfig(gifsy, 'deoleo', 'SSS', { salesAssistedRedeemEnabled: true });
      const call = mockPrisma.outletTypeClientConfig.upsert.mock.calls[0][0];
      expect(call.update).toEqual({ salesAssistedRedeemEnabled: true });
      expect(call.create.salesAssistedRedeemEnabled).toBe(true);
    });

    // ── Sub-Stockist KYC policy (SUBSTOCKIST-KYC.md §2) ──
    describe('Sub-Stockist KYC policy switch', () => {
      const staff: JwtPayload = { sub: 'st1', role: 'GIFSY_STAFF', clientId: 'gifsy', phone: '', name: '' };
      const row = (over: Record<string, unknown> = {}) => ({
        id: 'cfg1', clientId: 'bajaj', outletTypeId: 'ot1', isEnabled: true, displayName: null,
        loyaltyEnabled: true, schemesEnabled: true, visibilityEnabled: true, payoutsEnabled: true,
        leaderboardEnabled: true, targetsEnabled: true, kycRequired: true, salesAssistedRedeemEnabled: null,
        kycPolicy: 'STANDARD', ...over,
      });
      beforeEach(() => {
        mockPrisma.outletType.findFirst.mockResolvedValue({ id: 'ot1', code: 'SUB_STOCKIST', name: 'Sub Stockist' });
        mockPrisma.outletTypeClientConfig.findUnique.mockResolvedValue(null);
      });

      it('a GIFSY_STAFF cannot change the policy (403), and nothing is written', async () => {
        await expect(
          service.updateOutletTypeConfig(staff, 'bajaj', 'SUB_STOCKIST', { kycPolicy: 'SUBSTOCKIST' }),
        ).rejects.toThrow('Only a Gifsy Admin can change the KYC policy.');
        expect(mockPrisma.outletTypeClientConfig.upsert).not.toHaveBeenCalled();
      });

      it('refuses an unknown value — including the retired SUBSTOCKIST_ASM_DECLARATION (400)', async () => {
        for (const v of ['BOGUS', 'SUBSTOCKIST_ASM_DECLARATION']) {
          await expect(
            service.updateOutletTypeConfig(gifsy, 'bajaj', 'SUB_STOCKIST', { kycPolicy: v }),
          ).rejects.toThrow('kycPolicy must be STANDARD or SUBSTOCKIST');
        }
        expect(mockPrisma.outletTypeClientConfig.upsert).not.toHaveBeenCalled();
      });

      it('a GIFSY_ADMIN turns it on; the change is audit-logged old → new', async () => {
        mockPrisma.outletTypeClientConfig.upsert.mockResolvedValue(row({ kycPolicy: 'SUBSTOCKIST' }));
        const res = await service.updateOutletTypeConfig(gifsy, 'bajaj', 'SUB_STOCKIST', { kycPolicy: 'SUBSTOCKIST' });
        const call = mockPrisma.outletTypeClientConfig.upsert.mock.calls[0][0];
        expect(call.update).toEqual({ kycPolicy: 'SUBSTOCKIST' });
        expect(call.create).toMatchObject({ kycPolicy: 'SUBSTOCKIST' });
        expect(res).toMatchObject({ kycPolicy: 'SUBSTOCKIST' });
        expect(mockPrisma.auditLog.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            entityType: 'OUTLET_TYPE_CLIENT_CONFIG',
            oldValues: { kycPolicy: 'STANDARD' },
            newValues: { kycPolicy: 'SUBSTOCKIST' },
          }),
        });
      });

      it('F7: the policy read + upsert + audit row run in ONE transaction (all on the tx handle)', async () => {
        const tx = {
          outletTypeClientConfig: { findUnique: jest.fn().mockResolvedValue({ kycPolicy: 'STANDARD' }), upsert: jest.fn().mockResolvedValue(row({ kycPolicy: 'SUBSTOCKIST' })) },
          auditLog: { create: jest.fn().mockResolvedValue({}) },
        };
        mockPrisma.$transaction.mockImplementationOnce(async (cb: (t: typeof tx) => unknown) => cb(tx));
        await service.updateOutletTypeConfig(gifsy, 'bajaj', 'SUB_STOCKIST', { kycPolicy: 'SUBSTOCKIST' });
        expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
        expect(tx.outletTypeClientConfig.findUnique).toHaveBeenCalledTimes(1);
        expect(tx.outletTypeClientConfig.upsert).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
        // Nothing went through the non-transactional client.
        expect(mockPrisma.outletTypeClientConfig.upsert).not.toHaveBeenCalled();
        expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
      });

      it('F7: an unchanged policy writes no audit row (still inside the transaction)', async () => {
        mockPrisma.outletTypeClientConfig.findUnique.mockResolvedValue({ kycPolicy: 'SUBSTOCKIST' });
        mockPrisma.outletTypeClientConfig.upsert.mockResolvedValue(row({ kycPolicy: 'SUBSTOCKIST' }));
        await service.updateOutletTypeConfig(gifsy, 'bajaj', 'SUB_STOCKIST', { kycPolicy: 'SUBSTOCKIST' });
        expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
        expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
      });

      it("other fields' updates stay byte-identical (any Gifsy operator, no policy read, no audit row)", async () => {
        mockPrisma.outletTypeClientConfig.upsert.mockResolvedValue(row());
        await service.updateOutletTypeConfig(staff, 'bajaj', 'SUB_STOCKIST', { loyaltyEnabled: false });
        expect(mockPrisma.outletTypeClientConfig.upsert.mock.calls[0][0].update).toEqual({ loyaltyEnabled: false });
        expect(mockPrisma.auditLog.create).not.toHaveBeenCalled();
        expect(mockPrisma.outletTypeClientConfig.findUnique).not.toHaveBeenCalled();
        expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      });
    });
  });

  // ── §A-DOMAIN: tenant domains + branding assets + templateIds ──────────────

  const baseClient = (over: Record<string, unknown> = {}) => ({
    id: 'deoleo',
    internalName: 'Deoleo India',
    status: 'ACTIVE',
    onboardedAt: new Date('2025-01-01'),
    branding: {},
    features: {},
    notifications: {},
    ...over,
  });

  describe('updateClient — domains (validate + reconcile)', () => {
    it('rejects a non-.gifsy.in hostname (BadRequest) before touching domain rows', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      mockPrisma.client.update.mockResolvedValue(baseClient());
      await expect(
        service.updateClient(gifsy, 'deoleo', { domains: ['shop.example.com'] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.clientDomain.create).not.toHaveBeenCalled();
    });

    it('rejects a reserved first label like api.gifsy.in (BadRequest)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      mockPrisma.client.update.mockResolvedValue(baseClient());
      await expect(
        service.updateClient(gifsy, 'deoleo', { domains: ['api.gifsy.in'] }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a hostname already owned by another tenant (Conflict), probing case-insensitively + excluding self', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      mockPrisma.client.update.mockResolvedValue(baseClient());
      mockPrisma.clientDomain.findFirst.mockResolvedValue({ id: 'other-row' });
      await expect(
        service.updateClient(gifsy, 'deoleo', { domains: ['taken.gifsy.in'] }),
      ).rejects.toBeInstanceOf(ConflictException);
      const where = mockPrisma.clientDomain.findFirst.mock.calls[0][0].where;
      expect(where.clientId).toEqual({ not: 'deoleo' });
      expect(where.domain).toEqual({ equals: 'taken.gifsy.in', mode: 'insensitive' });
    });

    it('reconciles the set — deletes removed, creates added, and promotes a new primary when the old primary was removed', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      mockPrisma.client.update.mockResolvedValue(baseClient());
      mockPrisma.clientDomain.findFirst.mockResolvedValue(null);
      mockPrisma.clientDomain.findMany
        .mockResolvedValueOnce([
          { id: 'd1', clientId: 'deoleo', domain: 'old.gifsy.in', isPrimary: true },
          { id: 'd2', clientId: 'deoleo', domain: 'keep.gifsy.in', isPrimary: false },
        ])
        .mockResolvedValueOnce([
          { id: 'd2', clientId: 'deoleo', domain: 'keep.gifsy.in', isPrimary: false },
          { id: 'd3', clientId: 'deoleo', domain: 'new.gifsy.in', isPrimary: false },
        ]);

      await service.updateClient(gifsy, 'deoleo', {
        domains: ['keep.gifsy.in', 'new.gifsy.in'],
      });

      // old.gifsy.in removed…
      expect(mockPrisma.clientDomain.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['d1'] } },
      });
      // …new.gifsy.in created (keep already existed → not re-created), plus the canonical
      // deoleo.gifsy.in is always re-injected on update so a PATCH can never de-route a tenant…
      const created = mockPrisma.clientDomain.create.mock.calls.map(
        (c) => (c[0] as { data: { domain: string } }).data.domain,
      );
      expect(created).toEqual(['new.gifsy.in', 'deoleo.gifsy.in']);
      // …and since the primary was on the deleted row, the first supplied (branded) domain is promoted.
      expect(mockPrisma.clientDomain.update).toHaveBeenCalledWith({
        where: { id: 'd2' },
        data: { isPrimary: true },
      });
    });

    it('keeps an existing primary untouched when it is still in the set (exactly-one invariant)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      mockPrisma.client.update.mockResolvedValue(baseClient());
      mockPrisma.clientDomain.findFirst.mockResolvedValue(null);
      const rows = [
        { id: 'd1', clientId: 'deoleo', domain: 'deoleo.gifsy.in', isPrimary: true },
        { id: 'd2', clientId: 'deoleo', domain: 'shop.gifsy.in', isPrimary: false },
      ];
      mockPrisma.clientDomain.findMany
        .mockResolvedValueOnce(rows)
        .mockResolvedValueOnce(rows);

      await service.updateClient(gifsy, 'deoleo', {
        domains: ['deoleo.gifsy.in', 'shop.gifsy.in'],
      });

      // Nothing added/removed and the primary is already correct → no create/delete/re-flag.
      expect(mockPrisma.clientDomain.create).not.toHaveBeenCalled();
      expect(mockPrisma.clientDomain.deleteMany).not.toHaveBeenCalled();
      expect(mockPrisma.clientDomain.update).not.toHaveBeenCalled();
    });

    it('re-injects the canonical on an empty-domains PATCH — a tenant is never left unroutable', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      mockPrisma.client.update.mockResolvedValue(baseClient());
      mockPrisma.clientDomain.findFirst.mockResolvedValue(null);
      mockPrisma.clientDomain.findMany
        .mockResolvedValueOnce([
          { id: 'b1', clientId: 'deoleo', domain: 'branded.gifsy.in', isPrimary: true },
          { id: 'c1', clientId: 'deoleo', domain: 'deoleo.gifsy.in', isPrimary: false },
        ])
        .mockResolvedValueOnce([
          { id: 'c1', clientId: 'deoleo', domain: 'deoleo.gifsy.in', isPrimary: false },
        ]);

      await service.updateClient(gifsy, 'deoleo', { domains: [] });

      // The branded domain is removed, but the canonical deoleo.gifsy.in survives (never
      // re-created because it already existed) → the tenant keeps ≥1 domain + a primary.
      expect(mockPrisma.clientDomain.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['b1'] } },
      });
      expect(mockPrisma.clientDomain.create).not.toHaveBeenCalled();
      expect(mockPrisma.clientDomain.update).toHaveBeenCalledWith({
        where: { id: 'c1' },
        data: { isPrimary: true },
      });
    });
  });

  describe('createClient — canonical domain seeding', () => {
    const created = {
      id: 'acme',
      internalName: 'Acme',
      status: 'ONBOARDING',
      onboardedAt: new Date('2026-07-01'),
      branding: {},
      features: {},
    };

    it('always seeds <slug>.gifsy.in and marks it primary', async () => {
      mockPrisma.client.findUnique.mockResolvedValue(null);
      mockPrisma.client.create.mockResolvedValue(created);
      mockPrisma.outletType.findMany.mockResolvedValue([]);
      mockPrisma.clientDomain.findFirst.mockResolvedValue(null);
      mockPrisma.clientDomain.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: 'c1', clientId: 'acme', domain: 'acme.gifsy.in', isPrimary: false },
        ]);

      await service.createClient(gifsy, { slug: 'acme', internalName: 'Acme' } as never);

      expect(mockPrisma.clientDomain.create).toHaveBeenCalledWith({
        data: { clientId: 'acme', domain: 'acme.gifsy.in', isPrimary: false },
      });
      expect(mockPrisma.clientDomain.update).toHaveBeenCalledWith({
        where: { id: 'c1' },
        data: { isPrimary: true },
      });
      // The new tenant's config cache slot is primed/busted so it resolves immediately.
      expect(mockTenant.invalidateCache).toHaveBeenCalledWith('acme');
    });

    it('does not double-create the canonical when the caller also lists it (normalised + deduped)', async () => {
      mockPrisma.client.findUnique.mockResolvedValue(null);
      mockPrisma.client.create.mockResolvedValue(created);
      mockPrisma.outletType.findMany.mockResolvedValue([]);
      mockPrisma.clientDomain.findFirst.mockResolvedValue(null);
      mockPrisma.clientDomain.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: 'c1', clientId: 'acme', domain: 'acme.gifsy.in', isPrimary: false },
        ]);

      await service.createClient(gifsy, {
        slug: 'acme',
        internalName: 'Acme',
        domains: ['ACME.gifsy.in'],
      } as never);

      const created2 = mockPrisma.clientDomain.create.mock.calls.map(
        (c) => (c[0] as { data: { domain: string } }).data.domain,
      );
      expect(created2).toEqual(['acme.gifsy.in']);
    });

    it('marks an explicitly-supplied branded domain primary over the canonical', async () => {
      mockPrisma.client.findUnique.mockResolvedValue(null);
      mockPrisma.client.create.mockResolvedValue(created);
      mockPrisma.outletType.findMany.mockResolvedValue([]);
      mockPrisma.clientDomain.findFirst.mockResolvedValue(null);
      mockPrisma.clientDomain.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: 'c1', clientId: 'acme', domain: 'acme.gifsy.in', isPrimary: false },
          { id: 'c2', clientId: 'acme', domain: 'shop.gifsy.in', isPrimary: false },
        ]);

      await service.createClient(gifsy, {
        slug: 'acme',
        internalName: 'Acme',
        domains: ['shop.gifsy.in'],
      } as never);

      // The branded shop.gifsy.in (supplied) wins primary — not the appended canonical.
      expect(mockPrisma.clientDomain.update).toHaveBeenCalledWith({
        where: { id: 'c2' },
        data: { isPrimary: true },
      });
    });

    it('rejects a slug that collides with a reserved DOMAIN label (e.g. "status") cleanly, up front', async () => {
      await expect(
        service.createClient(gifsy, { slug: 'status', internalName: 'X' } as never),
      ).rejects.toBeInstanceOf(ConflictException);
      // Rejected before any DB work — no client row / domain write attempted.
      expect(mockPrisma.client.create).not.toHaveBeenCalled();
      expect(mockPrisma.clientDomain.create).not.toHaveBeenCalled();
    });
  });

  describe('getClientDetail — domains projection', () => {
    it('returns custom domains ordered primary-first', async () => {
      mockPrisma.client.findUnique.mockResolvedValue({
        id: 'deoleo',
        internalName: 'Deoleo',
        status: 'ACTIVE',
        onboardedAt: new Date('2025-01-01'),
        branding: {},
        features: {},
        approvalHierarchy: {},
        notifications: {},
        invoicing: {},
        wallet: {},
      });
      mockPrisma.clientDomain.findMany.mockResolvedValueOnce([
        { domain: 'deoleo.gifsy.in' },
        { domain: 'shop.gifsy.in' },
      ]);

      const detail = await service.getClientDetail(gifsy, 'deoleo');

      expect(detail.domains).toEqual(['deoleo.gifsy.in', 'shop.gifsy.in']);
      expect(mockPrisma.clientDomain.findMany).toHaveBeenCalledWith({
        where: { clientId: 'deoleo' },
        orderBy: [{ isPrimary: 'desc' }, { domain: 'asc' }],
      });
    });
  });

  describe('updateClient — branding asset URLs + notifications.templateIds', () => {
    it('persists wordmark/favicon URLs while preserving the existing logoUrl', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(
        baseClient({ branding: { displayName: 'Deoleo', logoUrl: 'https://cdn/logo.png' } }),
      );
      mockPrisma.client.update.mockImplementation(async ({ data }: { data: { branding: unknown } }) => ({
        ...baseClient(),
        branding: data.branding,
      }));

      await service.updateClient(gifsy, 'deoleo', {
        wordmarkWhiteUrl: 'https://cdn/ww.png',
        wordmarkColorUrl: 'https://cdn/wc.png',
        faviconUrl: 'https://cdn/fav.png',
      });

      const written = mockPrisma.client.update.mock.calls[0][0].data.branding;
      expect(written).toEqual({
        displayName: 'Deoleo',
        logoUrl: 'https://cdn/logo.png',
        wordmarkWhiteUrl: 'https://cdn/ww.png',
        wordmarkColorUrl: 'https://cdn/wc.png',
        faviconUrl: 'https://cdn/fav.png',
      });
    });

    it('deep-merges notifications.templateIds without dropping sibling / msg91 keys', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(
        baseClient({
          notifications: {
            whatsappSenderId: '91X',
            smsSenderId: 'DEO',
            msg91AuthKey: 'secret',
            templateIds: { otpVerification: 'otp_x' },
          },
        }),
      );
      mockPrisma.client.update.mockImplementation(async ({ data }: { data: { notifications: unknown } }) => ({
        ...baseClient(),
        notifications: data.notifications,
      }));

      await service.updateClient(gifsy, 'deoleo', {
        notifications: { templateIds: { kycApproved: 'new_tpl' } },
      });

      const written = mockPrisma.client.update.mock.calls[0][0].data.notifications;
      expect(written).toEqual({
        whatsappSenderId: '91X',
        smsSenderId: 'DEO',
        msg91AuthKey: 'secret', // never dropped
        templateIds: { otpVerification: 'otp_x', kycApproved: 'new_tpl' }, // merged
      });
    });
  });

  describe('uploadBrandingAsset', () => {
    const pngFile = {
      buffer: PNG_BYTES,
      size: PNG_BYTES.length,
      originalname: 'logo.png',
    } as Express.Multer.File;

    it('throws Forbidden for non-GIFSY callers', async () => {
      await expect(
        service.uploadBrandingAsset(partner, 'deoleo', pngFile, 'logo'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('404s (and never uploads) when the client does not exist', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(null);
      await expect(
        service.uploadBrandingAsset(gifsy, 'nope', pngFile, 'logo'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mockStorage.uploadFile).not.toHaveBeenCalled();
    });

    it('writes the uploaded URL into the correct branding field with the SNIFFED mime', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient({ branding: { displayName: 'Deoleo' } }));
      mockPrisma.client.update.mockImplementation(async ({ data }: { data: { branding: unknown } }) => ({
        ...baseClient(),
        branding: data.branding,
      }));
      const key = 'branding/deoleo/2026-07/5d3daa20-92f7-4ff8-8d2e-8ff59a429201-logo.png';
      mockStorage.generateKey.mockReturnValue(key);
      mockStorage.uploadFile.mockResolvedValue(`https://storage.googleapis.com/b/${key}`);

      const res = await service.uploadBrandingAsset(gifsy, 'deoleo', pngFile, 'logo');

      // The PUBLIC same-origin route URL (the bucket is private → a GCS URL 403s pre-login).
      expect(res.url).toBe(`/api/public/branding-assets?key=${encodeURIComponent(key)}`);
      expect(mockStorage.generateKey).toHaveBeenCalledWith('branding/deoleo', 'logo.png');
      // Trusted (sniffed) mime, not the client's claim.
      expect(mockStorage.uploadFile).toHaveBeenCalledWith(PNG_BYTES, key, 'image/png');
      const written = mockPrisma.client.update.mock.calls[0][0].data.branding;
      expect(written.logoUrl).toBe(res.url);
      expect(written.displayName).toBe('Deoleo'); // branding merge preserved
    });

    it('maps kind=favicon → faviconUrl', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      mockPrisma.client.update.mockImplementation(async ({ data }: { data: { branding: unknown } }) => ({
        ...baseClient(),
        branding: data.branding,
      }));
      const key = 'branding/deoleo/2026-07/5d3daa20-92f7-4ff8-8d2e-8ff59a429201-f.png';
      mockStorage.generateKey.mockReturnValue(key);
      mockStorage.uploadFile.mockResolvedValue('https://cdn/fav.png');

      await service.uploadBrandingAsset(
        gifsy,
        'deoleo',
        { buffer: PNG_BYTES, size: PNG_BYTES.length, originalname: 'f.png' } as Express.Multer.File,
        'favicon',
      );

      const written = mockPrisma.client.update.mock.calls[0][0].data.branding;
      expect(written.faviconUrl).toBe(`/api/public/branding-assets?key=${encodeURIComponent(key)}`);
    });

    it('derives the stored extension from the SNIFFED type, not the client filename', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      mockPrisma.client.update.mockImplementation(async ({ data }: { data: { branding: unknown } }) => ({
        ...baseClient(),
        branding: data.branding,
      }));
      mockStorage.generateKey.mockReturnValue('branding/deoleo/2026-07/5d3daa20-92f7-4ff8-8d2e-8ff59a429201-My_Logo.png');
      mockStorage.uploadFile.mockResolvedValue('x');
      await service.uploadBrandingAsset(
        gifsy,
        'deoleo',
        { buffer: PNG_BYTES, size: PNG_BYTES.length, originalname: 'My Logo.p ng' } as Express.Multer.File,
        'logo',
      );
      expect(mockStorage.generateKey).toHaveBeenCalledWith('branding/deoleo', 'My Logo.png');
    });

    it('caps a very long client filename at 100 chars (key stays servable)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      mockPrisma.client.update.mockImplementation(async ({ data }: { data: { branding: unknown } }) => ({
        ...baseClient(),
        branding: data.branding,
      }));
      mockStorage.generateKey.mockReturnValue('branding/deoleo/2026-07/5d3daa20-92f7-4ff8-8d2e-8ff59a429201-x.png');
      mockStorage.uploadFile.mockResolvedValue('x');
      await service.uploadBrandingAsset(
        gifsy,
        'deoleo',
        { buffer: PNG_BYTES, size: PNG_BYTES.length, originalname: `${'a'.repeat(400)}.png` } as Express.Multer.File,
        'logo',
      );
      expect(mockStorage.generateKey).toHaveBeenCalledWith('branding/deoleo', `${'a'.repeat(100)}.png`);
    });

    it('refuses (and never uploads) when the derived key would not be servable by the public route', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      mockStorage.generateKey.mockReturnValue('branding/deoleo/not-a-valid-shape.png');
      await expect(
        service.uploadBrandingAsset(gifsy, 'deoleo', pngFile, 'logo'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockStorage.uploadFile).not.toHaveBeenCalled();
    });

    it('rejects a TIFF (a sniffable image no <img> renders)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      const tiff = Buffer.from([0x49, 0x49, 0x2a, 0x00, 1, 2, 3, 4]);
      await expect(
        service.uploadBrandingAsset(
          gifsy,
          'deoleo',
          { buffer: tiff, size: tiff.length, originalname: 'x.tif' } as Express.Multer.File,
          'logo',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockStorage.uploadFile).not.toHaveBeenCalled();
    });

    it('rejects a non-image (PDF) even with a valid magic signature', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      const pdf = {
        buffer: PDF_BYTES,
        size: PDF_BYTES.length,
        originalname: 'x.pdf',
      } as Express.Multer.File;
      await expect(
        service.uploadBrandingAsset(gifsy, 'deoleo', pdf, 'logo'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockStorage.uploadFile).not.toHaveBeenCalled();
    });

    it('rejects a file over the 5 MB cap (before uploading)', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      const big = {
        buffer: PNG_BYTES,
        size: 6 * 1024 * 1024,
        originalname: 'logo.png',
      } as Express.Multer.File;
      await expect(
        service.uploadBrandingAsset(gifsy, 'deoleo', big, 'logo'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockStorage.uploadFile).not.toHaveBeenCalled();
    });

    it('rejects a missing file', async () => {
      mockPrisma.client.findFirst.mockResolvedValue(baseClient());
      await expect(
        service.uploadBrandingAsset(gifsy, 'deoleo', undefined as never, 'logo'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ── Wallet settings (GIFSY-operator, tenant-TARGETED money-path write) ──────
  describe('getWalletSettings', () => {
    it('throws Forbidden for non-GIFSY callers', async () => {
      await expect(service.getWalletSettings(partner, 'deoleo')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('throws NotFound when the target tenant does not exist', async () => {
      mockPrisma.client.findUnique.mockResolvedValue(null);
      await expect(service.getWalletSettings(gifsy, 'nope')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('reads the TARGET tenant slug (not the caller clientId) from the real stores', async () => {
      mockPrisma.client.findUnique.mockResolvedValue({ id: 'acme' });
      mockTenantSettings.getEffectiveSettings.mockResolvedValue({
        conversionRate: 2,
        minBankTransferAmount: 300,
        minVoucherFreeAmount: 150,
      });
      mockAdminCore.getPointsExpiry.mockResolvedValue({ pointsExpiryDays: 365 });

      // Caller is assumed into 'deoleo' but the path targets 'acme'.
      const res = await service.getWalletSettings(gifsy, 'acme');

      expect(mockTenantSettings.getEffectiveSettings).toHaveBeenCalledWith('acme');
      // getPointsExpiry is called with a payload re-pointed at the TARGET tenant.
      expect(mockAdminCore.getPointsExpiry.mock.calls[0][0]).toMatchObject({ clientId: 'acme' });
      expect(res).toEqual({
        slug: 'acme',
        conversionRate: 2,
        pointsExpiryDays: 365,
        minBankTransferAmount: 300,
        minVoucherFreeAmount: 150,
      });
    });
  });

  describe('updateWalletSettings', () => {
    const validDto = {
      conversionRate: 1.5,
      pointsExpiryDays: 180,
      minBankTransferAmount: 250,
      minVoucherFreeAmount: 250,
    };

    beforeEach(() => {
      mockPrisma.client.findUnique.mockResolvedValue({ id: 'acme' });
      mockTenantSettings.getEffectiveSettings.mockResolvedValue({
        conversionRate: 1.5,
        minBankTransferAmount: 250,
        minVoucherFreeAmount: 250,
      });
      mockAdminCore.getPointsExpiry.mockResolvedValue({ pointsExpiryDays: 180 });
      mockAdminCore.upsertSetting.mockResolvedValue({});
      mockAdminCore.setPointsExpiry.mockResolvedValue({ pointsExpiryDays: 180 });
    });

    it('throws Forbidden for non-GIFSY callers (before any write)', async () => {
      await expect(
        service.updateWalletSettings(partner, 'acme', validDto),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockAdminCore.upsertSetting).not.toHaveBeenCalled();
    });

    it('throws NotFound for an unknown target tenant (before any write)', async () => {
      mockPrisma.client.findUnique.mockResolvedValue(null);
      await expect(
        service.updateWalletSettings(gifsy, 'nope', validDto),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mockAdminCore.upsertSetting).not.toHaveBeenCalled();
    });

    it('MONEY GUARD: rejects a zero conversion rate (divide-by-zero) with no write', async () => {
      await expect(
        service.updateWalletSettings(gifsy, 'acme', { ...validDto, conversionRate: 0 }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockAdminCore.upsertSetting).not.toHaveBeenCalled();
      expect(mockAdminCore.setPointsExpiry).not.toHaveBeenCalled();
    });

    it('MONEY GUARD: rejects a negative conversion rate with no write', async () => {
      await expect(
        service.updateWalletSettings(gifsy, 'acme', { ...validDto, conversionRate: -1 }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockAdminCore.upsertSetting).not.toHaveBeenCalled();
    });

    it('MONEY GUARD: rejects a sub-MIN_RATE rate the read layer would silently drop', async () => {
      await expect(
        service.updateWalletSettings(gifsy, 'acme', { ...validDto, conversionRate: 0.001 }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockAdminCore.upsertSetting).not.toHaveBeenCalled();
    });

    it('rejects a negative redemption floor with no write', async () => {
      await expect(
        service.updateWalletSettings(gifsy, 'acme', { ...validDto, minBankTransferAmount: -5 }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockAdminCore.upsertSetting).not.toHaveBeenCalled();
    });

    it('MONEY GUARD: rejects a zero/negative/non-integer pointsExpiryDays with no write (0 ≠ never)', async () => {
      for (const bad of [0, -1, 3.5]) {
        await expect(
          service.updateWalletSettings(gifsy, 'acme', { ...validDto, pointsExpiryDays: bad }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(mockAdminCore.setPointsExpiry).not.toHaveBeenCalled();
      expect(mockAdminCore.upsertSetting).not.toHaveBeenCalled();
    });

    it('DELEGATES to the REAL settings writes, re-pointed at the TARGET tenant, and snaps the rate', async () => {
      // 1.567 must snap to the centi grid the money path enforces (Math.round(rate*100)/100) → 1.57.
      await service.updateWalletSettings(gifsy, 'acme', { ...validDto, conversionRate: 1.567 });

      // Every upsertSetting call carries a payload targeting 'acme' (not the caller's 'deoleo').
      for (const call of mockAdminCore.upsertSetting.mock.calls) {
        expect(call[0]).toMatchObject({ clientId: 'acme' });
      }
      const byKey = Object.fromEntries(
        mockAdminCore.upsertSetting.mock.calls.map((c) => [c[1].key, c[1].value]),
      );
      expect(byKey.conversionRate).toBe(1.57); // snapped to 2 dp
      expect(byKey.minBankTransferAmount).toBe(250);
      expect(byKey.minVoucherFreeAmount).toBe(250);
      // Points expiry delegated to the real PointExpiryConfig write, also target-scoped.
      expect(mockAdminCore.setPointsExpiry.mock.calls[0][0]).toMatchObject({ clientId: 'acme' });
      expect(mockAdminCore.setPointsExpiry.mock.calls[0][1]).toEqual({ pointsExpiryDays: 180 });
    });

    it('passes pointsExpiryDays=null (never expire) straight through to the real write', async () => {
      await service.updateWalletSettings(gifsy, 'acme', { ...validDto, pointsExpiryDays: null });
      expect(mockAdminCore.setPointsExpiry.mock.calls[0][1]).toEqual({ pointsExpiryDays: null });
    });

    it('returns the freshly-read authoritative values after the writes', async () => {
      const res = await service.updateWalletSettings(gifsy, 'acme', validDto);
      expect(res).toEqual({
        slug: 'acme',
        conversionRate: 1.5,
        pointsExpiryDays: 180,
        minBankTransferAmount: 250,
        minVoucherFreeAmount: 250,
      });
    });
  });

  // ── getSecurityEvents (BE-2) — platform-wide refresh-token-reuse feed ─────────
  // The gate is platformWide() (NOT assertGifsy): un-assumed GIFSY only. This is a
  // cross-tenant view that must never be served to a CLIENT_ADMIN or to an ASSUMED
  // GIFSY operator (pinned to a tenant) — proving @Roles('GIFSY_ADMIN') alone is
  // insufficient here.
  describe('getSecurityEvents', () => {
    const assumedGifsy: JwtPayload = {
      sub: 'admin1', role: 'GIFSY_ADMIN', clientId: 'deoleo', assumed: true, phone: '', name: '',
    } as JwtPayload;

    it('un-assumed GIFSY → returns { windowDays, count, events } aggregated platform-wide', async () => {
      mockPrisma.auditLog.count.mockResolvedValue(2);
      mockPrisma.auditLog.findMany.mockResolvedValue([
        {
          id: 'ev1',
          targetUserId: 'u1',
          entityId: 'u1',
          metadata: { event: 'refresh_token_reuse', clientId: 'deoleo' },
          createdAt: new Date('2026-08-10T00:00:00Z'),
        },
        {
          id: 'ev2',
          targetUserId: null, // falls back to entityId
          entityId: 'u9',
          metadata: { event: 'refresh_token_reuse' }, // no clientId → null
          createdAt: new Date('2026-08-09T00:00:00Z'),
        },
      ]);

      const res = await service.getSecurityEvents(gifsy);

      expect(res.windowDays).toBe(30);
      expect(res.count).toBe(2);
      expect(res.events).toEqual([
        { id: 'ev1', userId: 'u1', clientId: 'deoleo', at: new Date('2026-08-10T00:00:00Z') },
        { id: 'ev2', userId: 'u9', clientId: null, at: new Date('2026-08-09T00:00:00Z') },
      ]);

      // Filters on the SECURITY_EVENT/LOGOUT + metadata discriminator the writer stamps.
      const findWhere = mockPrisma.auditLog.findMany.mock.calls[0][0].where;
      expect(findWhere).toMatchObject({
        entityType: 'SECURITY_EVENT',
        action: 'LOGOUT',
        metadata: { path: ['event'], equals: 'refresh_token_reuse' },
      });
    });

    it('CLIENT_ADMIN → Forbidden, no DB read', async () => {
      const clientAdmin: JwtPayload = {
        sub: 'ca1', role: 'CLIENT_ADMIN', clientId: 'deoleo', phone: '', name: '',
      } as JwtPayload;
      await expect(service.getSecurityEvents(clientAdmin)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.auditLog.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.auditLog.count).not.toHaveBeenCalled();
    });

    it('ASSUMED GIFSY (assumed:true) → Forbidden — @Roles alone would admit them; platformWide rejects', async () => {
      await expect(service.getSecurityEvents(assumedGifsy)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.auditLog.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.auditLog.count).not.toHaveBeenCalled();
    });
  });
});
