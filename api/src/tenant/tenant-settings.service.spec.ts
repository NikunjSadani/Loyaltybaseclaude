import { parseNewOutletCutoffDate, TenantSettingsService } from './tenant-settings.service';

/**
 * Minimal Prisma mock. findMany serves getEffectiveSettings; findUnique serves the
 * uncached getVisibilityEnabledUncached read (resolves the single matching row by key).
 */
function makePrisma(rows: { settingKey: string; settingValue: unknown }[]) {
  return {
    programSetting: {
      findMany: jest.fn().mockResolvedValue(rows),
      findUnique: jest.fn(({ where }: { where: { clientId_settingKey: { settingKey: string } } }) =>
        Promise.resolve(rows.find((r) => r.settingKey === where.clientId_settingKey.settingKey) ?? null),
      ),
    },
  } as any;
}

describe('TenantSettingsService', () => {
  const ORIGINAL_ENV = process.env.POINTS_CONVERSION_RATE;
  afterEach(() => {
    if (ORIGINAL_ENV === undefined) delete process.env.POINTS_CONVERSION_RATE;
    else process.env.POINTS_CONVERSION_RATE = ORIGINAL_ENV;
  });

  it('returns typed defaults when there are no rows', async () => {
    const svc = new TenantSettingsService(makePrisma([]));
    const s = await svc.getEffectiveSettings('deoleo');
    expect(s.minBankTransferAmount).toBe(250);
    expect(s.minVoucherFreeAmount).toBe(250);
    expect(s.paceAmberThreshold).toBe(10);
    expect(s.redemptionChannels).toEqual({ physicalGifts: true, vouchers: true, bankTransfer: true });
    expect(s.salesApp).toEqual({ ledgerLabel: 'Wallet', upiEnabled: false, upiManualEntry: false });
    expect(s.creditsPayouts.notifyEmails).toEqual([]);
    // Master visibility switch defaults OFF (opt-in per tenant).
    expect(s.visibilityEnabled).toBe(false);
    // GSTIN-compulsory defaults ON (opt-out per tenant) — the inverse of visibility.
    expect(s.kycGstinRequired).toBe(true);
  });

  it('overlays kycGstinRequired=false; ignores a non-boolean value (default TRUE kept)', async () => {
    const off = await new TenantSettingsService(
      makePrisma([{ settingKey: 'kycGstinRequired', settingValue: false }]),
    ).getEffectiveSettings('deoleo');
    expect(off.kycGstinRequired).toBe(false);

    // A malformed (non-boolean) row is rejected → the compulsory default (TRUE) is kept.
    const bad = await new TenantSettingsService(
      makePrisma([{ settingKey: 'kycGstinRequired', settingValue: 'no' }]),
    ).getEffectiveSettings('deoleo');
    expect(bad.kycGstinRequired).toBe(true);
  });

  it('getEffectiveSettings({fresh:true}) bypasses the per-instance cache and refreshes it (R6)', async () => {
    const rows: { settingKey: string; settingValue: unknown }[] = [
      { settingKey: 'salesApp', settingValue: { upiManualEntry: false } },
    ];
    const prisma = makePrisma(rows);
    prisma.programSetting.findMany.mockImplementation(() => Promise.resolve([...rows]));
    const svc = new TenantSettingsService(prisma);
    expect((await svc.getEffectiveSettings('bajaj')).salesApp.upiManualEntry).toBe(false);
    // Flag flipped ON by a write served on ANOTHER instance — this instance's cache is stale.
    rows[0] = { settingKey: 'salesApp', settingValue: { upiManualEntry: true } };
    expect((await svc.getEffectiveSettings('bajaj')).salesApp.upiManualEntry).toBe(false); // cached
    expect((await svc.getEffectiveSettings('bajaj', { fresh: true })).salesApp.upiManualEntry).toBe(true);
    expect(prisma.programSetting.findMany).toHaveBeenCalledTimes(2);
    // …and the fresh read refreshed the cache for subsequent plain reads.
    expect((await svc.getEffectiveSettings('bajaj')).salesApp.upiManualEntry).toBe(true);
    expect(prisma.programSetting.findMany).toHaveBeenCalledTimes(2);
  });

  describe('getVisibilityEnabledUncached', () => {
    it('returns false when there is no row (default OFF / fail-closed)', async () => {
      expect(await new TenantSettingsService(makePrisma([])).getVisibilityEnabledUncached('deoleo')).toBe(false);
    });

    it('returns true only for a strictly-boolean true row', async () => {
      const on = makePrisma([{ settingKey: 'visibilityEnabled', settingValue: true }]);
      expect(await new TenantSettingsService(on).getVisibilityEnabledUncached('deoleo')).toBe(true);

      // Non-boolean truthy values do NOT enable (no coercion → fail-closed).
      const strung = makePrisma([{ settingKey: 'visibilityEnabled', settingValue: 'true' }]);
      expect(await new TenantSettingsService(strung).getVisibilityEnabledUncached('deoleo')).toBe(false);
    });

    it('fails CLOSED (false) when the read throws', async () => {
      const prisma = { programSetting: { findUnique: jest.fn().mockRejectedValue(new Error('db down')) } } as any;
      expect(await new TenantSettingsService(prisma).getVisibilityEnabledUncached('deoleo')).toBe(false);
    });
  });

  describe('creditUploadNegativeDeductions (upload deductions switch — default OFF, fail closed)', () => {
    it('defaults OFF in the effective settings; only a strict boolean true turns it on', async () => {
      expect((await new TenantSettingsService(makePrisma([])).getEffectiveSettings('deoleo')).creditUploadNegativeDeductions).toBe(false);
      const on = makePrisma([{ settingKey: 'creditUploadNegativeDeductions', settingValue: true }]);
      expect((await new TenantSettingsService(on).getEffectiveSettings('bajaj')).creditUploadNegativeDeductions).toBe(true);
      const strung = makePrisma([{ settingKey: 'creditUploadNegativeDeductions', settingValue: 'true' }]);
      expect((await new TenantSettingsService(strung).getEffectiveSettings('bajaj')).creditUploadNegativeDeductions).toBe(false);
    });

    it('uncached money-path read: absent / non-boolean / read error → OFF; strict true → ON', async () => {
      expect(await new TenantSettingsService(makePrisma([])).getCreditUploadNegativeDeductionsUncached('deoleo')).toBe(false);
      const on = makePrisma([{ settingKey: 'creditUploadNegativeDeductions', settingValue: true }]);
      expect(await new TenantSettingsService(on).getCreditUploadNegativeDeductionsUncached('bajaj')).toBe(true);
      const one = makePrisma([{ settingKey: 'creditUploadNegativeDeductions', settingValue: 1 }]);
      expect(await new TenantSettingsService(one).getCreditUploadNegativeDeductionsUncached('bajaj')).toBe(false);
      const down = { programSetting: { findUnique: jest.fn().mockRejectedValue(new Error('db down')) } } as any;
      expect(await new TenantSettingsService(down).getCreditUploadNegativeDeductionsUncached('bajaj')).toBe(false);
    });
  });

  describe('newOutletCutoffDate (Same-store growth split — default EMPTY)', () => {
    it('absent → null; a stored real date round-trips; empty / malformed → null', async () => {
      expect((await new TenantSettingsService(makePrisma([])).getEffectiveSettings('deoleo')).newOutletCutoffDate).toBeNull();
      const set = makePrisma([{ settingKey: 'newOutletCutoffDate', settingValue: '2026-05-01' }]);
      expect((await new TenantSettingsService(set).getEffectiveSettings('bajaj')).newOutletCutoffDate).toBe('2026-05-01');
      for (const bad of ['', '2026-02-30', 'May 2026', 20260501, null]) {
        const p = makePrisma([{ settingKey: 'newOutletCutoffDate', settingValue: bad }]);
        expect((await new TenantSettingsService(p).getEffectiveSettings('bajaj')).newOutletCutoffDate).toBeNull();
      }
    });

    it('parseNewOutletCutoffDate trims and rejects impossible days', () => {
      expect(parseNewOutletCutoffDate(' 2026-05-01 ')).toBe('2026-05-01');
      expect(parseNewOutletCutoffDate('2024-02-29')).toBe('2024-02-29');
      expect(parseNewOutletCutoffDate('2026-02-29')).toBeNull();
      expect(parseNewOutletCutoffDate(undefined)).toBeNull();
    });
  });

  describe('getKycGstinRequiredUncached (fail-SAFE = compulsory)', () => {
    it('returns TRUE when there is no row (default ON / opt-out)', async () => {
      expect(await new TenantSettingsService(makePrisma([])).getKycGstinRequiredUncached('deoleo')).toBe(true);
    });

    it('returns false ONLY for a strict boolean false row', async () => {
      const off = makePrisma([{ settingKey: 'kycGstinRequired', settingValue: false }]);
      expect(await new TenantSettingsService(off).getKycGstinRequiredUncached('deoleo')).toBe(false);

      const on = makePrisma([{ settingKey: 'kycGstinRequired', settingValue: true }]);
      expect(await new TenantSettingsService(on).getKycGstinRequiredUncached('deoleo')).toBe(true);

      // A non-boolean value does NOT disable — fail toward compulsory.
      const strung = makePrisma([{ settingKey: 'kycGstinRequired', settingValue: 'false' }]);
      expect(await new TenantSettingsService(strung).getKycGstinRequiredUncached('deoleo')).toBe(true);
    });

    it('fails SAFE (true) when the read throws', async () => {
      const prisma = { programSetting: { findUnique: jest.fn().mockRejectedValue(new Error('db down')) } } as any;
      expect(await new TenantSettingsService(prisma).getKycGstinRequiredUncached('deoleo')).toBe(true);
    });
  });

  it('overlays visibilityEnabled=true and ignores a non-boolean value', async () => {
    const on = await new TenantSettingsService(
      makePrisma([{ settingKey: 'visibilityEnabled', settingValue: true }]),
    ).getEffectiveSettings('deoleo');
    expect(on.visibilityEnabled).toBe(true);

    // A malformed (non-boolean) row is rejected → default OFF is kept.
    const bad = await new TenantSettingsService(
      makePrisma([{ settingKey: 'visibilityEnabled', settingValue: 'yes' }]),
    ).getEffectiveSettings('deoleo');
    expect(bad.visibilityEnabled).toBe(false);
  });

  it('overlays salesApp.upiManualEntry=true; a partial salesApp PUT keeps the default (false)', async () => {
    const on = await new TenantSettingsService(
      makePrisma([{ settingKey: 'salesApp', settingValue: { upiManualEntry: true } }]),
    ).getEffectiveSettings('deoleo');
    expect(on.salesApp.upiManualEntry).toBe(true);

    // A partial salesApp overlay that omits upiManualEntry keeps the default (false).
    const partial = await new TenantSettingsService(
      makePrisma([{ settingKey: 'salesApp', settingValue: { upiEnabled: true } }]),
    ).getEffectiveSettings('deoleo');
    expect(partial.salesApp.upiManualEntry).toBe(false);
  });

  it('Fix B — salesApp.upiManualEntry=true FORCES uniquenessPolicy.upi=true even when the policy flag is off', async () => {
    // Manual UPI entry can collide (a hand-typed VPA), so dedup must run regardless of the
    // uniqueness policy flag. upiManualEntry=true + upi=false → effective upi flipped to true.
    const forced = await new TenantSettingsService(
      makePrisma([
        { settingKey: 'salesApp',         settingValue: { upiManualEntry: true } },
        { settingKey: 'uniquenessPolicy', settingValue: { gst: true, phone: true, bank: false, upi: false } },
      ]),
    ).getEffectiveSettings('deoleo');
    expect(forced.uniquenessPolicy.upi).toBe(true);

    // QR-only tenant (upiManualEntry=false) with upi=false → effective upi stays false (unaffected).
    const unaffected = await new TenantSettingsService(
      makePrisma([
        { settingKey: 'salesApp',         settingValue: { upiManualEntry: false } },
        { settingKey: 'uniquenessPolicy', settingValue: { gst: true, phone: true, bank: false, upi: false } },
      ]),
    ).getEffectiveSettings('deoleo');
    expect(unaffected.uniquenessPolicy.upi).toBe(false);
  });

  it('uniquenessPolicyStored exposes the STORED policy (pre-Fix-B) while uniquenessPolicy stays derived', async () => {
    // stored upi=false + upiManualEntry=true → derived upi=true, stored view upi=false
    // (so the admin UI never writes the derived value back).
    const derived = await new TenantSettingsService(
      makePrisma([
        { settingKey: 'salesApp',         settingValue: { upiManualEntry: true } },
        { settingKey: 'uniquenessPolicy', settingValue: { gst: true, phone: true, bank: true, upi: false } },
      ]),
    ).getEffectiveSettings('deoleo');
    expect(derived.uniquenessPolicy.upi).toBe(true);
    expect(derived.uniquenessPolicyStored.upi).toBe(false);
    expect(derived.uniquenessPolicyStored).toEqual({ gst: true, phone: true, bank: true, upi: false });
    // Separate objects — mutating one never leaks into the other.
    expect(derived.uniquenessPolicyStored).not.toBe(derived.uniquenessPolicy);

    // stored upi=true → both true.
    const storedOn = await new TenantSettingsService(
      makePrisma([
        { settingKey: 'salesApp',         settingValue: { upiManualEntry: true } },
        { settingKey: 'uniquenessPolicy', settingValue: { gst: true, phone: true, bank: false, upi: true } },
      ]),
    ).getEffectiveSettings('deoleo');
    expect(storedOn.uniquenessPolicy.upi).toBe(true);
    expect(storedOn.uniquenessPolicyStored.upi).toBe(true);

    // No rows → stored view equals the default policy.
    const none = await new TenantSettingsService(makePrisma([])).getEffectiveSettings('deoleo');
    expect(none.uniquenessPolicyStored).toEqual({ gst: true, phone: true, bank: false, upi: false });
  });

  it('derives the default conversionRate from POINTS_CONVERSION_RATE env', async () => {
    process.env.POINTS_CONVERSION_RATE = '2';
    const svc = new TenantSettingsService(makePrisma([]));
    expect(await svc.getConversionRate('deoleo')).toBe(2);
  });

  it('falls back to 1 when the env rate is unset or invalid', async () => {
    delete process.env.POINTS_CONVERSION_RATE;
    expect(await new TenantSettingsService(makePrisma([])).getConversionRate('x')).toBe(1);
    process.env.POINTS_CONVERSION_RATE = '0';
    expect(await new TenantSettingsService(makePrisma([])).getConversionRate('x')).toBe(1);
    process.env.POINTS_CONVERSION_RATE = 'abc';
    expect(await new TenantSettingsService(makePrisma([])).getConversionRate('x')).toBe(1);
  });

  it('overlays a scalar override and rejects an invalid one', async () => {
    const svc = new TenantSettingsService(makePrisma([
      { settingKey: 'conversionRate', settingValue: 5 },
      { settingKey: 'minBankTransferAmount', settingValue: 500 },
      { settingKey: 'paceAmberThreshold', settingValue: -3 }, // invalid (<0) -> ignored
    ]));
    const s = await svc.getEffectiveSettings('deoleo');
    expect(s.conversionRate).toBe(5);
    expect(s.minBankTransferAmount).toBe(500);
    expect(s.paceAmberThreshold).toBe(10); // default kept
  });

  it('rejects a non-positive conversionRate override (keeps env default)', async () => {
    process.env.POINTS_CONVERSION_RATE = '1';
    const svc = new TenantSettingsService(makePrisma([
      { settingKey: 'conversionRate', settingValue: 0 },
    ]));
    expect(await svc.getConversionRate('deoleo')).toBe(1);
  });

  it('rejects a conversionRate too small for the centi snapshot (< 0.005), keeps default', async () => {
    process.env.POINTS_CONVERSION_RATE = '1';
    // 0.001 would round to conversionRateCenti=0 and defeat the rate-freeze → rejected.
    const tooSmall = new TenantSettingsService(makePrisma([
      { settingKey: 'conversionRate', settingValue: 0.001 },
    ]));
    expect(await tooSmall.getConversionRate('deoleo')).toBe(1);
    // 0.005 is the smallest representable rate (centi=1) and IS accepted.
    const ok = new TenantSettingsService(makePrisma([
      { settingKey: 'conversionRate', settingValue: 0.005 },
    ]));
    expect(await ok.getConversionRate('deoleo')).toBe(0.005);
  });

  it('DEEP-MERGES a partial nested override, keeping sibling defaults', async () => {
    const svc = new TenantSettingsService(makePrisma([
      { settingKey: 'redemptionChannels', settingValue: { bankTransfer: false } },
      { settingKey: 'creditsPayouts', settingValue: { monthCutoffDay: 5 } },
    ]));
    const s = await svc.getEffectiveSettings('deoleo');
    // only bankTransfer flipped; the other two stay default true
    expect(s.redemptionChannels).toEqual({ physicalGifts: true, vouchers: true, bankTransfer: false });
    // only monthCutoffDay overridden; caps + notifyEmails stay default
    expect(s.creditsPayouts.monthCutoffDay).toBe(5);
    expect(s.creditsPayouts.safetyCapPoints).toBe(50000);
    expect(s.creditsPayouts.notifyEmails).toEqual([]);
  });

  it('floors the safety caps at 1 so a stored 0 cannot freeze all credit uploads', async () => {
    const svc = new TenantSettingsService(makePrisma([
      { settingKey: 'creditsPayouts', settingValue: { safetyCapPoints: 0, safetyCapInr: 0 } },
    ]));
    const s = await svc.getEffectiveSettings('deoleo');
    expect(s.creditsPayouts.safetyCapPoints).toBe(1);
    expect(s.creditsPayouts.safetyCapInr).toBe(1);
  });

  it('coerces a numeric string and filters non-string notifyEmails', async () => {
    const svc = new TenantSettingsService(makePrisma([
      { settingKey: 'minVoucherFreeAmount', settingValue: '300' },
      { settingKey: 'creditsPayouts', settingValue: { notifyEmails: ['a@b.com', 5, null, '', '   ', 'c@d.com'] } },
    ]));
    const s = await svc.getEffectiveSettings('deoleo');
    expect(s.minVoucherFreeAmount).toBe(300);
    // non-strings AND empty/whitespace strings are dropped (so a `[""]` can't swallow notifications)
    expect(s.creditsPayouts.notifyEmails).toEqual(['a@b.com', 'c@d.com']);
  });

  it('caches per clientId and busts on invalidate', async () => {
    const prisma = makePrisma([]);
    const svc = new TenantSettingsService(prisma);
    await svc.getEffectiveSettings('deoleo');
    await svc.getEffectiveSettings('deoleo');
    expect(prisma.programSetting.findMany).toHaveBeenCalledTimes(1); // 2nd read cached
    svc.invalidate('deoleo');
    await svc.getEffectiveSettings('deoleo');
    expect(prisma.programSetting.findMany).toHaveBeenCalledTimes(2); // re-read after bust
  });

  describe('outletPrograms / outletCategories allow-lists', () => {
    it('defaults include the prior hardcoded program + category lists', async () => {
      const svc = new TenantSettingsService(makePrisma([]));
      const s = await svc.getEffectiveSettings('deoleo');
      expect(s.outletPrograms).toEqual(['Trade Loyalty', 'Gold Programme']);
      expect(s.outletCategories).toEqual(['Premium', 'Standard', 'Economy']);
    });

    it('a custom array overlays (replaces) the defaults wholesale', async () => {
      const svc = new TenantSettingsService(makePrisma([
        { settingKey: 'outletPrograms',   settingValue: ['Alpha', 'Beta'] },
        { settingKey: 'outletCategories', settingValue: ['Gold', 'Silver', 'Bronze'] },
      ]));
      const s = await svc.getEffectiveSettings('deoleo');
      expect(s.outletPrograms).toEqual(['Alpha', 'Beta']);
      expect(s.outletCategories).toEqual(['Gold', 'Silver', 'Bronze']);
    });

    it('keeps the default when the value is a non-array or an empty list', async () => {
      const notArray = await new TenantSettingsService(makePrisma([
        { settingKey: 'outletPrograms', settingValue: 'Trade Loyalty' },
      ])).getEffectiveSettings('deoleo');
      expect(notArray.outletPrograms).toEqual(['Trade Loyalty', 'Gold Programme']);

      const empty = await new TenantSettingsService(makePrisma([
        { settingKey: 'outletCategories', settingValue: [] },
      ])).getEffectiveSettings('deoleo');
      expect(empty.outletCategories).toEqual(['Premium', 'Standard', 'Economy']);

      // A list that reduces to empty after cleaning (blanks + non-strings only) also keeps default.
      const reducesToEmpty = await new TenantSettingsService(makePrisma([
        { settingKey: 'outletPrograms', settingValue: ['', '   ', 5, null] },
      ])).getEffectiveSettings('deoleo');
      expect(reducesToEmpty.outletPrograms).toEqual(['Trade Loyalty', 'Gold Programme']);
    });

    it('trims entries, drops blanks/non-strings, and dedupes (order-preserving)', async () => {
      const svc = new TenantSettingsService(makePrisma([
        { settingKey: 'outletPrograms', settingValue: ['  Trade Loyalty  ', 'Gold', '', 'Gold', 7, 'Platinum'] },
      ]));
      const s = await svc.getEffectiveSettings('deoleo');
      expect(s.outletPrograms).toEqual(['Trade Loyalty', 'Gold', 'Platinum']);
    });
  });

  describe('otpTemplates + getOtpTemplateId', () => {
    it('defaults every otpTemplates field to empty string', async () => {
      const s = await new TenantSettingsService(makePrisma([])).getEffectiveSettings('deoleo');
      expect(s.otpTemplates).toEqual({
        login: '', redemptionSelf: '', kycConsent: '', redemptionSales: '', kycApproverDeclaration: '',
      });
    });

    it('DEEP-MERGES a partial otpTemplates override, keeping sibling defaults + trimming', async () => {
      const svc = new TenantSettingsService(makePrisma([
        { settingKey: 'otpTemplates', settingValue: { login: '  login-tpl  ', redemptionSales: 'sales-tpl' } },
      ]));
      const s = await svc.getEffectiveSettings('deoleo');
      expect(s.otpTemplates).toEqual({
        login: 'login-tpl', redemptionSelf: '', kycConsent: '', redemptionSales: 'sales-tpl', kycApproverDeclaration: '',
      });
    });

    it('coerces a non-string otpTemplates field to empty string', async () => {
      const svc = new TenantSettingsService(makePrisma([
        { settingKey: 'otpTemplates', settingValue: { login: 42, kycConsent: null } },
      ]));
      const s = await svc.getEffectiveSettings('deoleo');
      expect(s.otpTemplates.login).toBe('');
      expect(s.otpTemplates.kycConsent).toBe('');
    });

    it('getOtpTemplateId returns the configured value for a set purpose', async () => {
      const svc = new TenantSettingsService(makePrisma([
        { settingKey: 'otpTemplates', settingValue: { login: 'login-tpl' } },
      ]));
      expect(await svc.getOtpTemplateId('deoleo', 'login')).toBe('login-tpl');
    });

    it('getOtpTemplateId returns undefined for an empty/unset purpose', async () => {
      const svc = new TenantSettingsService(makePrisma([
        { settingKey: 'otpTemplates', settingValue: { login: 'login-tpl' } },
      ]));
      // kycConsent unset → undefined (fall back to the global env template).
      expect(await svc.getOtpTemplateId('deoleo', 'kycConsent')).toBeUndefined();
    });

    it('getOtpTemplateId returns undefined for a falsy clientId (no DB read)', async () => {
      const prisma = makePrisma([{ settingKey: 'otpTemplates', settingValue: { login: 'x' } }]);
      const svc = new TenantSettingsService(prisma);
      expect(await svc.getOtpTemplateId(undefined, 'login')).toBeUndefined();
      expect(await svc.getOtpTemplateId(null, 'login')).toBeUndefined();
      expect(await svc.getOtpTemplateId('', 'login')).toBeUndefined();
      expect(prisma.programSetting.findMany).not.toHaveBeenCalled();
    });

    it('getOtpTemplateId returns undefined (never throws) when the read throws', async () => {
      const prisma = { programSetting: { findMany: jest.fn().mockRejectedValue(new Error('db down')) } } as any;
      const svc = new TenantSettingsService(prisma);
      // getEffectiveSettings fails-soft to defaults (all ''), so this resolves to undefined.
      await expect(svc.getOtpTemplateId('deoleo', 'login')).resolves.toBeUndefined();
    });
  });

  describe('visibilityConfig (POSM capture config)', () => {
    it('defaults to a dormant config (empty scope/levels, freq 1, geo-fence off @ 50m)', async () => {
      const s = await new TenantSettingsService(makePrisma([])).getEffectiveSettings('deoleo');
      expect(s.visibilityConfig).toEqual({
        outletScope:        [],
        frequencyPerMonth:  1,
        allowedSalesLevels: [],
        geoFence:           { enabled: false, radiusMeters: 50 },
        programs:           [],
        subPrograms:        [],
      });
    });

    it('overlays a full valid config', async () => {
      const svc = new TenantSettingsService(makePrisma([
        {
          settingKey: 'visibilityConfig',
          settingValue: {
            outletScope:        ['SSS', 'SSS_TOT'],
            frequencyPerMonth:  4,
            allowedSalesLevels: ['XSR', 'SO', 'ASM'],
            geoFence:           { enabled: true, radiusMeters: 200 },
          },
        },
      ]));
      const s = await svc.getEffectiveSettings('deoleo');
      expect(s.visibilityConfig).toEqual({
        outletScope:        ['SSS', 'SSS_TOT'],
        frequencyPerMonth:  4,
        allowedSalesLevels: ['XSR', 'SO', 'ASM'],
        geoFence:           { enabled: true, radiusMeters: 200 },
        programs:           [],
        subPrograms:        [],
      });
    });

    it('salesPhotoViewLevels: present only when a non-empty list is stored (absent / empty → no key)', async () => {
      const withList = await new TenantSettingsService(makePrisma([
        { settingKey: 'visibilityConfig', settingValue: { outletScope: ['SSS'], salesPhotoViewLevels: [' XSR', 'SO', 'SO', 'ASM'] } },
      ])).getEffectiveSettings('bajaj');
      expect(withList.visibilityConfig.salesPhotoViewLevels).toEqual(['XSR', 'SO', 'ASM']);
      const empty = await new TenantSettingsService(makePrisma([
        { settingKey: 'visibilityConfig', settingValue: { outletScope: ['SSS'], salesPhotoViewLevels: [] } },
      ])).getEffectiveSettings('deoleo');
      expect(empty.visibilityConfig).not.toHaveProperty('salesPhotoViewLevels');
      const dflt = await new TenantSettingsService(makePrisma([])).getEffectiveSettings('deoleo');
      expect(dflt.visibilityConfig).not.toHaveProperty('salesPhotoViewLevels');
    });

    it('allowApproveOverride: present (true) ONLY when stored strictly true; absent / false / "true" → no key', async () => {
      const on = await new TenantSettingsService(makePrisma([
        { settingKey: 'visibilityConfig', settingValue: { outletScope: ['SSS'], allowApproveOverride: true } },
      ])).getEffectiveSettings('bajaj');
      expect(on.visibilityConfig.allowApproveOverride).toBe(true);
      for (const v of [false, 'true', 1, null]) {
        const off = await new TenantSettingsService(makePrisma([
          { settingKey: 'visibilityConfig', settingValue: { outletScope: ['SSS'], allowApproveOverride: v } },
        ])).getEffectiveSettings('x');
        expect(off.visibilityConfig).not.toHaveProperty('allowApproveOverride');
      }
      const dflt = await new TenantSettingsService(makePrisma([])).getEffectiveSettings('deoleo');
      expect(dflt.visibilityConfig).not.toHaveProperty('allowApproveOverride');
    });

    it('overrideGraceDays: present ONLY when stored as an integer 1–10; 0 / out of range / "3" / absent → no key', async () => {
      const on = await new TenantSettingsService(makePrisma([
        { settingKey: 'visibilityConfig', settingValue: { outletScope: ['SSS'], overrideGraceDays: 3 } },
      ])).getEffectiveSettings('bajaj');
      expect(on.visibilityConfig.overrideGraceDays).toBe(3);
      for (const v of [0, -1, 11, 2.5, '3', true, null]) {
        const off = await new TenantSettingsService(makePrisma([
          { settingKey: 'visibilityConfig', settingValue: { outletScope: ['SSS'], overrideGraceDays: v } },
        ])).getEffectiveSettings('x');
        expect(off.visibilityConfig).not.toHaveProperty('overrideGraceDays');
      }
      const dflt = await new TenantSettingsService(makePrisma([])).getEffectiveSettings('deoleo');
      expect(dflt.visibilityConfig).not.toHaveProperty('overrideGraceDays');
    });

    it('dedupes/trims the code allow-lists but ALLOWS empty (no default backfill)', async () => {
      const svc = new TenantSettingsService(makePrisma([
        {
          settingKey: 'visibilityConfig',
          settingValue: {
            outletScope:        ['  SSS ', 'SSS', '', 5, 'SSS_TOT'],
            allowedSalesLevels: [], // explicitly empty → stays empty (no default list to fall back to)
          },
        },
      ]));
      const s = await svc.getEffectiveSettings('deoleo');
      expect(s.visibilityConfig.outletScope).toEqual(['SSS', 'SSS_TOT']);
      expect(s.visibilityConfig.allowedSalesLevels).toEqual([]);
    });

    it('APPLIES-TO: an OLD stored config without programs/subPrograms keys → [] for both', async () => {
      const s = await new TenantSettingsService(makePrisma([
        {
          settingKey: 'visibilityConfig',
          settingValue: {
            outletScope:        ['SSS'],
            frequencyPerMonth:  2,
            allowedSalesLevels: ['XSR'],
            geoFence:           { enabled: true, radiusMeters: 75 },
          },
        },
      ])).getEffectiveSettings('deoleo');
      expect(s.visibilityConfig.programs).toEqual([]);
      expect(s.visibilityConfig.subPrograms).toEqual([]);
      expect(s.visibilityConfig.outletScope).toEqual(['SSS']);
    });

    it('APPLIES-TO: overlays programs/subPrograms (trim, drop blanks/non-strings, dedupe); non-array → []', async () => {
      const s = await new TenantSettingsService(makePrisma([
        {
          settingKey: 'visibilityConfig',
          settingValue: {
            outletScope: ['SSS'],
            programs:    [' Gold ', 'Gold', '', 7, 'Silver'],
            subPrograms: 'Tier A',
          },
        },
      ])).getEffectiveSettings('deoleo');
      expect(s.visibilityConfig.programs).toEqual(['Gold', 'Silver']);
      expect(s.visibilityConfig.subPrograms).toEqual([]);
    });

    it('APPLIES-TO: default programs/subPrograms arrays are copies, never the cached default reference', async () => {
      const svc = new TenantSettingsService(makePrisma([]));
      const a = await svc.getEffectiveSettings('deoleo');
      a.visibilityConfig.programs.push('MUTATED');
      a.visibilityConfig.subPrograms.push('MUTATED');
      const b = await new TenantSettingsService(makePrisma([])).getEffectiveSettings('deoleo');
      expect(b.visibilityConfig.programs).toEqual([]);
      expect(b.visibilityConfig.subPrograms).toEqual([]);
    });

    it('rejects frequencyPerMonth 0 and 5 → default 1; accepts 1..4', async () => {
      const zero = await new TenantSettingsService(makePrisma([
        { settingKey: 'visibilityConfig', settingValue: { frequencyPerMonth: 0 } },
      ])).getEffectiveSettings('deoleo');
      expect(zero.visibilityConfig.frequencyPerMonth).toBe(1);

      const five = await new TenantSettingsService(makePrisma([
        { settingKey: 'visibilityConfig', settingValue: { frequencyPerMonth: 5 } },
      ])).getEffectiveSettings('deoleo');
      expect(five.visibilityConfig.frequencyPerMonth).toBe(1);

      const three = await new TenantSettingsService(makePrisma([
        { settingKey: 'visibilityConfig', settingValue: { frequencyPerMonth: 3 } },
      ])).getEffectiveSettings('deoleo');
      expect(three.visibilityConfig.frequencyPerMonth).toBe(3);
    });

    it('clamps geoFence.radiusMeters: negative/zero/6000 → default 50; keeps a valid value', async () => {
      const cases: [unknown, number][] = [[-10, 50], [0, 50], [6000, 50], [1, 1], [5000, 5000], [50, 50]];
      for (const [radius, expected] of cases) {
        const s = await new TenantSettingsService(makePrisma([
          { settingKey: 'visibilityConfig', settingValue: { geoFence: { enabled: true, radiusMeters: radius } } },
        ])).getEffectiveSettings('deoleo');
        expect(s.visibilityConfig.geoFence.radiusMeters).toBe(expected);
      }
    });

    it('coerces a non-array outletScope → [] and a non-boolean geoFence.enabled → default false', async () => {
      const svc = new TenantSettingsService(makePrisma([
        {
          settingKey: 'visibilityConfig',
          settingValue: { outletScope: 'SSS', geoFence: { enabled: 'yes', radiusMeters: 100 } },
        },
      ]));
      const s = await svc.getEffectiveSettings('deoleo');
      expect(s.visibilityConfig.outletScope).toEqual([]);
      expect(s.visibilityConfig.geoFence.enabled).toBe(false);
      expect(s.visibilityConfig.geoFence.radiusMeters).toBe(100);
    });

    it('is REPLACE-WHOLE: a partial PUT rebuilds the entire block from defaults (omitted siblings reset)', async () => {
      // A writer that PUTs only frequencyPerMonth resets scope/levels/geoFence to DEFAULTS,
      // not to any previously-stored value — the nested-key contract.
      const svc = new TenantSettingsService(makePrisma([
        { settingKey: 'visibilityConfig', settingValue: { frequencyPerMonth: 2 } },
      ]));
      const s = await svc.getEffectiveSettings('deoleo');
      expect(s.visibilityConfig).toEqual({
        outletScope:        [],
        frequencyPerMonth:  2,
        allowedSalesLevels: [],
        geoFence:           { enabled: false, radiusMeters: 50 },
        programs:           [],
        subPrograms:        [],
      });
    });

    it('ignores a non-object visibilityConfig row (keeps default)', async () => {
      const s = await new TenantSettingsService(makePrisma([
        { settingKey: 'visibilityConfig', settingValue: 'nope' },
      ])).getEffectiveSettings('deoleo');
      expect(s.visibilityConfig).toEqual({
        outletScope:        [],
        frequencyPerMonth:  1,
        allowedSalesLevels: [],
        geoFence:           { enabled: false, radiusMeters: 50 },
        programs:           [],
        subPrograms:        [],
      });
    });
  });

  describe('tdsPolicy + resolveTdsPolicy', () => {
    it('defaults to the default-on policy {SEC_194C, GROSS_UP} when absent', async () => {
      const s = await new TenantSettingsService(makePrisma([])).getEffectiveSettings('deoleo');
      expect(s.tdsPolicy).toEqual({ section: 'SEC_194C', methodology: 'GROSS_UP' });
    });

    it('resolveTdsPolicy returns the default-on policy when absent', async () => {
      const p = await new TenantSettingsService(makePrisma([])).resolveTdsPolicy('deoleo');
      expect(p).toEqual({ section: 'SEC_194C', methodology: 'GROSS_UP' });
    });

    it('passes through every valid section × methodology combination', async () => {
      const combos: Array<{ section: string; methodology: string }> = [
        { section: 'SEC_194R', methodology: 'DEDUCT' },
        { section: 'SEC_194R', methodology: 'GROSS_UP' },
        { section: 'SEC_194C', methodology: 'DEDUCT' },
        { section: 'SEC_194C', methodology: 'GROSS_UP' },
      ];
      for (const combo of combos) {
        const p = await new TenantSettingsService(
          makePrisma([{ settingKey: 'tdsPolicy', settingValue: combo }]),
        ).resolveTdsPolicy('deoleo');
        expect(p).toEqual(combo);
      }
    });

    it('resolveTdsPolicy THROWS (fail-closed, SCOPED to the money path) on a malformed value', async () => {
      const bad: unknown[] = [
        { section: 'SEC_194X', methodology: 'GROSS_UP' }, // bad section literal
        { section: 'SEC_194C', methodology: 'NET' },       // bad methodology literal
        { section: 'SEC_194C' },                            // missing methodology
        { methodology: 'DEDUCT' },                          // missing section
        { section: 194, methodology: 'DEDUCT' },            // non-string section
        'SEC_194C',                                         // non-object
        null,                                               // non-object
      ];
      for (const settingValue of bad) {
        const svc = new TenantSettingsService(makePrisma([{ settingKey: 'tdsPolicy', settingValue }]));
        await expect(svc.resolveTdsPolicy('deoleo')).rejects.toThrow(/tdsPolicy/);
      }
    });

    it('getEffectiveSettings STAYS ROBUST on a malformed tdsPolicy — falls back to default, never throws (blast-radius scoping)', async () => {
      const svc = new TenantSettingsService(
        makePrisma([{ settingKey: 'tdsPolicy', settingValue: { section: 'SEC_194X', methodology: 'NOPE' } }]),
      );
      const s = await svc.getEffectiveSettings('deoleo');
      // A bad TDS value must NOT take down conversionRate/channels/visibility for the tenant.
      expect(s.tdsPolicy).toEqual({ section: 'SEC_194C', methodology: 'GROSS_UP' });
      expect(s.conversionRate).toBeGreaterThan(0);
    });
  });

  it('falls back to defaults if the settings read throws (never crashes a money path)', async () => {
    const prisma = { programSetting: { findMany: jest.fn().mockRejectedValue(new Error('db down')) } } as any;
    const svc = new TenantSettingsService(prisma);
    const s = await svc.getEffectiveSettings('deoleo');
    expect(s.minBankTransferAmount).toBe(250);
  });

  describe('getOutletTypes', () => {
    // The service calls outletTypeClientConfig.findMany TWICE (once via the shared
    // loadOutletTypeDisplayNames helper, once for code/name); a single mock serves both.
    function makeOutletTypePrisma(
      rows: Array<{ outletTypeId: string; displayName: string | null; code: string; name: string }>,
    ) {
      return {
        outletTypeClientConfig: {
          findMany: jest.fn(({ select }: { select: Record<string, unknown> }) =>
            // The helper selects {outletTypeId, displayName}; the service selects
            // {outletTypeId, outletType:{code,name}}. Return the shape each caller asked for.
            Promise.resolve(
              rows.map((r) =>
                'displayName' in select
                  ? { outletTypeId: r.outletTypeId, displayName: r.displayName }
                  : { outletTypeId: r.outletTypeId, outletType: { code: r.code, name: r.name } },
              ),
            ),
          ),
        },
      } as any;
    }

    it('DEOLEO (no displayName overrides) → every row carries displayName:null and label===name (byte-identical fallback)', async () => {
      const svc = new TenantSettingsService(
        makeOutletTypePrisma([
          { outletTypeId: 't1', displayName: null, code: 'SSS', name: 'SSS' },
          { outletTypeId: 't2', displayName: null, code: 'WHOLESALER', name: 'Wholesaler' },
        ]),
      );
      const out = await svc.getOutletTypes('deoleo');
      expect(out).toEqual([
        { code: 'SSS', label: 'SSS', name: 'SSS', displayName: null },
        { code: 'WHOLESALER', label: 'Wholesaler', name: 'Wholesaler', displayName: null },
      ]);
    });

    it('BAJAJ (SSS→RLP, WHOLESALER→BSC) → overrides surface in displayName+label; code stays stable', async () => {
      const svc = new TenantSettingsService(
        makeOutletTypePrisma([
          { outletTypeId: 't1', displayName: 'RLP', code: 'SSS', name: 'SSS' },
          { outletTypeId: 't2', displayName: 'BSC', code: 'WHOLESALER', name: 'Wholesaler' },
          { outletTypeId: 't3', displayName: null, code: 'SUB_STOCKIST', name: 'Sub-Stockist' },
        ]),
      );
      const out = await svc.getOutletTypes('bajaj');
      const byCode = Object.fromEntries(out.map((o) => [o.code, o]));
      expect(byCode.SSS).toEqual({ code: 'SSS', label: 'RLP', name: 'SSS', displayName: 'RLP' });
      expect(byCode.WHOLESALER).toEqual({ code: 'WHOLESALER', label: 'BSC', name: 'Wholesaler', displayName: 'BSC' });
      // Unset type falls back to its global name, displayName null.
      expect(byCode.SUB_STOCKIST).toEqual({
        code: 'SUB_STOCKIST', label: 'Sub-Stockist', name: 'Sub-Stockist', displayName: null,
      });
    });

    it('a blank/whitespace displayName is treated as unset (trimmed → null fallback)', async () => {
      const svc = new TenantSettingsService(
        makeOutletTypePrisma([{ outletTypeId: 't1', displayName: '   ', code: 'SSS', name: 'SSS' }]),
      );
      const out = await svc.getOutletTypes('x');
      expect(out[0]).toEqual({ code: 'SSS', label: 'SSS', name: 'SSS', displayName: null });
    });
  });
});
