// @vitest-environment node
/**
 * §A-DOMAIN "P5" — normalizeFeatures shapes a raw (possibly sparse) DB features
 * blob into a fully-populated FeatureFlags with conservative defaults, so FE
 * consumers can read nested keys (partnerApp.showLeaderboard) without null guards.
 */

import { describe, it, expect } from 'vitest';
import { normalizeFeatures, DEFAULT_FEATURES } from '../tenant-features';
import { isLocationRequired } from '../location-required';

describe('normalizeFeatures', () => {
  it('returns full DEFAULT_FEATURES for an empty / missing blob', () => {
    expect(normalizeFeatures(undefined)).toEqual(DEFAULT_FEATURES);
    expect(normalizeFeatures(null)).toEqual(DEFAULT_FEATURES);
    expect(normalizeFeatures({})).toEqual(DEFAULT_FEATURES);
  });

  it('always yields a nested partnerApp object even when the blob omits it', () => {
    const f = normalizeFeatures({ walletModule: true });
    expect(f.partnerApp).toBeDefined();
    expect(typeof f.partnerApp.showLeaderboard).toBe('boolean');
  });

  it('passes through real DB values over the defaults', () => {
    const f = normalizeFeatures({
      visibilityInvoiceModule: true,
      walletModule: false,
      partnerApp: { showLeaderboard: true },
    });
    expect(f.visibilityInvoiceModule).toBe(true);
    expect(f.walletModule).toBe(false);
    expect(f.partnerApp.showLeaderboard).toBe(true);
    // Unspecified partnerApp siblings fall back to defaults.
    expect(f.partnerApp.showWallet).toBe(DEFAULT_FEATURES.partnerApp.showWallet);
  });

  it('ignores non-boolean junk and falls back to the default for that key', () => {
    const f = normalizeFeatures({ walletModule: 'yes', partnerApp: { showLeaderboard: 1 } });
    expect(f.walletModule).toBe(DEFAULT_FEATURES.walletModule);
    expect(f.partnerApp.showLeaderboard).toBe(DEFAULT_FEATURES.partnerApp.showLeaderboard);
  });

  it('carries the captureBankAtRedemption flag, defaulting OFF', () => {
    // JOB A: default OFF everywhere → Deoleo + all tenants byte-identical until enabled.
    expect(DEFAULT_FEATURES.captureBankAtRedemption).toBe(false);
    expect(normalizeFeatures({}).captureBankAtRedemption).toBe(false);
    // A tenant (e.g. Bajaj) that turns it on via the console reads back true.
    expect(normalizeFeatures({ captureBankAtRedemption: true }).captureBankAtRedemption).toBe(true);
    // Non-boolean junk falls back to the default (OFF).
    expect(normalizeFeatures({ captureBankAtRedemption: 'yes' }).captureBankAtRedemption).toBe(false);
  });

  it('carries the offerTiles flag, defaulting OFF (This month\'s offers admin dormant)', () => {
    expect(DEFAULT_FEATURES.offerTiles).toBe(false);
    expect(normalizeFeatures({}).offerTiles).toBe(false);
    expect(normalizeFeatures({ offerTiles: true }).offerTiles).toBe(true);
    expect(normalizeFeatures({ offerTiles: 'yes' }).offerTiles).toBe(false);
  });

  it('carries the salesImport flag, defaulting OFF', () => {
    expect(DEFAULT_FEATURES.salesImport).toBe(false);
    expect(normalizeFeatures({}).salesImport).toBe(false);
    expect(normalizeFeatures({ salesImport: true }).salesImport).toBe(true);
    expect(normalizeFeatures({ salesImport: 'yes' }).salesImport).toBe(false);
  });

  it('carries the allowPayoutWithoutPan behaviour flag, defaulting OFF', () => {
    expect(DEFAULT_FEATURES.allowPayoutWithoutPan).toBe(false);
    expect(normalizeFeatures({}).allowPayoutWithoutPan).toBe(false);
    expect(normalizeFeatures({ allowPayoutWithoutPan: true }).allowPayoutWithoutPan).toBe(true);
    expect(normalizeFeatures({ allowPayoutWithoutPan: 'true' }).allowPayoutWithoutPan).toBe(false);
  });

  it('carries the gifsyRejectFastTrack behaviour flag, defaulting OFF', () => {
    expect(DEFAULT_FEATURES.gifsyRejectFastTrack).toBe(false);
    expect(normalizeFeatures({}).gifsyRejectFastTrack).toBe(false);
    expect(normalizeFeatures({ gifsyRejectFastTrack: true }).gifsyRejectFastTrack).toBe(true);
    expect(normalizeFeatures({ gifsyRejectFastTrack: 'true' }).gifsyRejectFastTrack).toBe(false);
  });

  it('carries the requireLocation behaviour flag (location gate), DEFAULT ON — off only on an explicit false (owner 2026-11-21)', () => {
    expect(DEFAULT_FEATURES.requireLocation).toBe(true);
    expect(normalizeFeatures({}).requireLocation).toBe(true);
    expect(normalizeFeatures(undefined).requireLocation).toBe(true);
    expect(normalizeFeatures({ requireLocation: true }).requireLocation).toBe(true);
    expect(normalizeFeatures({ requireLocation: false }).requireLocation).toBe(false);
  });

  it('carries the scratchCards / scratchOnly flags (D25-1), DEFAULT OFF — on only for an explicit boolean true', () => {
    expect(DEFAULT_FEATURES.scratchCards).toBe(false);
    expect(DEFAULT_FEATURES.scratchOnly).toBe(false);
    for (const blob of [undefined, null, {}]) {
      expect(normalizeFeatures(blob).scratchCards).toBe(false);
      expect(normalizeFeatures(blob).scratchOnly).toBe(false);
    }
    expect(normalizeFeatures({ scratchCards: true, scratchOnly: true })).toMatchObject({ scratchCards: true, scratchOnly: true });
    expect(normalizeFeatures({ scratchCards: true }).scratchOnly).toBe(false);
    // Junk never turns the module on.
    expect(normalizeFeatures({ scratchCards: 'true', scratchOnly: 1 })).toMatchObject({ scratchCards: false, scratchOnly: false });
  });

  it('a tenant without scratch keys (Deoleo/Bajaj shape) normalises exactly as before, plus the two keys OFF', () => {
    // Representative existing-tenant blob: mixed module + behaviour flags, partial partnerApp, no scratch keys.
    const existing = {
      visibilityInvoiceModule: true, kycApprovalFlow: true, salesTeamApp: true, walletModule: true,
      captureBankAtRedemption: true, salesImport: true, wholesalerPayoutInclActivation: true,
      gifsyRejectFastTrack: true, kycGovRegistrationDoc: true, partnerApp: { showLeaderboard: true },
    };
    const out = normalizeFeatures(existing);
    // The key set is the pre-scratch set + exactly scratchCards / scratchOnly.
    const PRE_SCRATCH_KEYS = [
      'visibilityInvoiceModule', 'kycApprovalFlow', 'kycAddressProofWaiver', 'soDeclarationKyc', 'outletMasterGeo',
      'allowPayoutWithoutPan', 'gifsyRejectFastTrack', 'kycGovRegistrationDoc', 'requireLocation',
      'campaignEnrollmentForm', 'salesTeamApp', 'walletModule', 'referralModule', 'selfEnrollmentAllowed',
      'nonKycOutletCampaigns', 'multiLevelApproval', 'rbacEnforcement', 'hubbleVoucherEnabled', 'rlpBscView',
      'catalogueMrpSlash', 'partnerDashboardV2', 'captureBankAtRedemption', 'offerTiles', 'salesImport',
      'wholesalerPayoutInclActivation', 'helpVideos', 'partnerApp',
    ];
    // + scratchHideTier ("Hide the tier from reps and outlets", owner 2026-12-07) — OFF unless stored exactly true.
    // + scratchOutletMapping ("Outlet beats + ISR mapping", owner 2026-12-07) — OFF unless stored exactly true.
    // + scratchOneRedemptionPerOutlet ("One redemption per outlet per campaign", owner 2026-12-15) — OFF unless stored exactly true.
    // + scratchFreeOutletName ("Outlet name is free text", owner 2026-12-16) — OFF unless stored exactly true.
    // + spinWheel / spinOnly (Spin the Wheel, owner 2026-12-25) — OFF unless stored exactly true.
    expect(Object.keys(out).sort()).toEqual([...PRE_SCRATCH_KEYS, 'scratchCards', 'scratchOnly', 'scratchHideTier', 'scratchOutletMapping', 'scratchOneRedemptionPerOutlet', 'scratchFreeOutletName', 'spinWheel', 'spinOnly'].sort());
    expect(out).toMatchObject({ spinWheel: false, spinOnly: false });
    expect(out).toMatchObject({ scratchCards: false, scratchOnly: false, scratchHideTier: false, scratchOutletMapping: false, scratchOneRedemptionPerOutlet: false, scratchFreeOutletName: false });
    expect(normalizeFeatures({ ...existing, scratchFreeOutletName: 'true' }).scratchFreeOutletName).toBe(false);
    expect(normalizeFeatures({ ...existing, scratchFreeOutletName: true }).scratchFreeOutletName).toBe(true);
    expect(normalizeFeatures({ ...existing, scratchOneRedemptionPerOutlet: 'true' }).scratchOneRedemptionPerOutlet).toBe(false);
    expect(normalizeFeatures({ ...existing, scratchOneRedemptionPerOutlet: true }).scratchOneRedemptionPerOutlet).toBe(true);
    expect(normalizeFeatures({ ...existing, scratchHideTier: 'true' }).scratchHideTier).toBe(false);
    expect(normalizeFeatures({ ...existing, scratchOutletMapping: 'true' }).scratchOutletMapping).toBe(false);
    expect(normalizeFeatures({ ...existing, scratchOutletMapping: true }).scratchOutletMapping).toBe(true);
    // Adding the scratch keys to the blob changes nothing else.
    const { scratchCards: _a, scratchOnly: _b, scratchHideTier: _e, scratchOutletMapping: _g, scratchOneRedemptionPerOutlet: _i, scratchFreeOutletName: _k, ...rest } = normalizeFeatures({ ...existing, scratchCards: true, scratchOnly: true, scratchHideTier: true, scratchOutletMapping: true, scratchOneRedemptionPerOutlet: true, scratchFreeOutletName: true });
    const { scratchCards: _c, scratchOnly: _d, scratchHideTier: _f, scratchOutletMapping: _h, scratchOneRedemptionPerOutlet: _j, scratchFreeOutletName: _l, ...restBefore } = out;
    expect(rest).toEqual(restBefore);
    // And every existing key still reads the stored value (spot-check across module, behaviour and nested flags).
    expect(out).toMatchObject({ visibilityInvoiceModule: true, captureBankAtRedemption: true, kycGovRegistrationDoc: true });
    expect(out.partnerApp.showLeaderboard).toBe(true);
  });

  it('spinWheel / spinOnly: DEFAULT OFF, on only for an explicit boolean true', () => {
    for (const blob of [undefined, null, {}, { spinWheel: 'true', spinOnly: 1 }]) {
      expect(normalizeFeatures(blob)).toMatchObject({ spinWheel: false, spinOnly: false });
    }
    expect(normalizeFeatures({ spinWheel: true })).toMatchObject({ spinWheel: true, spinOnly: false });
    expect(normalizeFeatures({ spinWheel: true, spinOnly: true })).toMatchObject({ spinWheel: true, spinOnly: true });
  });

  it('isLocationRequired (the ONE FE read): absent → ON, true → ON, explicit false → OFF', () => {
    expect(isLocationRequired({})).toBe(true);
    expect(isLocationRequired(null)).toBe(true);
    expect(isLocationRequired({ requireLocation: true })).toBe(true);
    expect(isLocationRequired({ requireLocation: false })).toBe(false);
  });
});
