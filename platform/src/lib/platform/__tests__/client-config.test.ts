// @vitest-environment node
/**
 * TDD tests for the ClientConfig type system and pure helper functions.
 * Run: npx vitest run src/lib/platform/__tests__/client-config.test.ts
 *
 * §A-DOMAIN "P5": the in-code CLIENT_REGISTRY is now a MINIMAL fallback — each entry
 * spreads DEFAULT_CLIENT_CONFIG and overrides only identity + branding. Rich
 * per-tenant features/partnerClasses/invoicing/hierarchy are DB-served, so the pure
 * helpers below are exercised against a local RICH_CONFIG fixture rather than the
 * (now minimal) DEOLEO_CONFIG seed.
 */

import { describe, it, expect } from 'vitest';
import {
  isFeatureEnabled,
  buildCssVariables,
  type ClientConfig,
  type FeatureKey,
} from '../client-config';
import { DEOLEO_CONFIG } from '../client-registry';
import { DEFAULT_CLIENT_CONFIG } from '../default-client-config';

// A config with features switched on for isFeatureEnabled (independent of the reduced registry).
const RICH_CONFIG: ClientConfig = {
  ...DEFAULT_CLIENT_CONFIG,
  slug: 'rich',
  internalName: 'Rich Co',
  branding: { ...DEFAULT_CLIENT_CONFIG.branding, displayName: 'Rich Co', primaryColor: '#16a34a' },
  features: {
    ...DEFAULT_CLIENT_CONFIG.features,
    visibilityInvoiceModule: true,
    nonKycOutletCampaigns: true,
    multiLevelApproval: true,
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Deoleo seed config — now a MINIMAL registry fallback
// ─────────────────────────────────────────────────────────────────────────────

describe('DEOLEO_CONFIG seed (minimal registry fallback)', () => {
  it('has a valid slug', () => {
    expect(DEOLEO_CONFIG.slug).toBe('deoleo');
  });

  it('keeps the branded domain seed for cold-start domain→slug resolution', () => {
    expect(DEOLEO_CONFIG.domains).toContain('deoleoloyalty.gifsy.in');
  });

  it('keeps the tenant branding (cold-start fallback before the DB overlay warms)', () => {
    expect(DEOLEO_CONFIG.branding.primaryColor).toBe('#16a34a');
    expect(DEOLEO_CONFIG.branding.displayName).toBe('Deoleo India');
  });

  it('inherits DEFAULT (conservative) features — rich per-tenant flags are DB-served', () => {
    // The registry no longer carries per-tenant feature richness; it mirrors DEFAULT.
    expect(DEOLEO_CONFIG.features).toEqual(DEFAULT_CLIENT_CONFIG.features);
    expect(isFeatureEnabled(DEOLEO_CONFIG, 'walletModule')).toBe(true);
    expect(isFeatureEnabled(DEOLEO_CONFIG, 'visibilityInvoiceModule')).toBe(false);
  });

  it('keeps the gifsyRejectFastTrack behaviour flag OFF by default (Deoleo unchanged)', () => {
    expect(DEFAULT_CLIENT_CONFIG.features.gifsyRejectFastTrack).toBe(false);
    expect(DEOLEO_CONFIG.features.gifsyRejectFastTrack).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// isFeatureEnabled
// ─────────────────────────────────────────────────────────────────────────────

describe('isFeatureEnabled', () => {
  const cfg = (overrides: Partial<ClientConfig['features']>): ClientConfig => ({
    ...RICH_CONFIG,
    features: { ...RICH_CONFIG.features, ...overrides },
  });

  it('returns true when flag is on', () => {
    expect(isFeatureEnabled(cfg({ walletModule: true }), 'walletModule')).toBe(true);
  });

  it('returns false when flag is off', () => {
    expect(isFeatureEnabled(cfg({ walletModule: false }), 'walletModule')).toBe(false);
  });

  it('returns false for unknown flag key gracefully', () => {
    // TypeScript prevents this at compile time, but runtime should not throw
    expect(() =>
      isFeatureEnabled(RICH_CONFIG, 'nonExistentFlag' as FeatureKey),
    ).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// buildCssVariables
// ─────────────────────────────────────────────────────────────────────────────

describe('buildCssVariables', () => {
  it('returns a CSS string with --brand-primary set to the config color', () => {
    const css = buildCssVariables(DEOLEO_CONFIG);
    expect(css).toContain('--brand-primary');
    expect(css).toContain('#16a34a');
  });

  it('includes --brand-primary-dark and --brand-primary-light', () => {
    const css = buildCssVariables(DEOLEO_CONFIG);
    expect(css).toContain('--brand-primary-dark');
    expect(css).toContain('--brand-primary-light');
  });

  it('wraps variables in :root selector', () => {
    const css = buildCssVariables(DEOLEO_CONFIG);
    expect(css.trim().startsWith(':root')).toBe(true);
  });

  it('produces different CSS for a different brand color', () => {
    const altConfig: ClientConfig = {
      ...DEOLEO_CONFIG,
      branding: { ...DEOLEO_CONFIG.branding, primaryColor: '#2563eb' },
    };
    const css = buildCssVariables(altConfig);
    expect(css).toContain('#2563eb');
    expect(css).not.toContain('#16a34a');
  });

  // ── AF-9: the output feeds a `<style dangerouslySetInnerHTML>` sink, so a
  //         malformed/attacker-controlled primaryColor must never break out of
  //         the <style> element. The builder falls back to a safe hex.
  it('AF-9: never emits a </style> or <script> breakout for a malicious color', () => {
    const evil: ClientConfig = {
      ...DEOLEO_CONFIG,
      branding: {
        ...DEOLEO_CONFIG.branding,
        primaryColor: 'red}</style><script>alert(1)</script>',
      },
    };
    const css = buildCssVariables(evil);
    expect(css).not.toContain('</style>');
    expect(css).not.toContain('<script>');
    expect(css).not.toContain('alert(1)');
    // Falls back to the safe default so the variable still renders.
    expect(css).toContain('#16a34a');
  });

  it('AF-9: the raw-interpolated --brand-primary is always a 6-digit hex', () => {
    for (const bad of ['', 'rgb(0,0,0)', '#xyzxyz', '#fff', 'green', '#12345', '#1234567']) {
      const css = buildCssVariables({
        ...DEOLEO_CONFIG,
        branding: { ...DEOLEO_CONFIG.branding, primaryColor: bad },
      });
      const m = /--brand-primary:\s*([^;]+);/.exec(css);
      expect(m).not.toBeNull();
      expect(m![1].trim()).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });

  it('AF-9: a valid custom hex still passes through untouched', () => {
    const css = buildCssVariables({
      ...DEOLEO_CONFIG,
      branding: { ...DEOLEO_CONFIG.branding, primaryColor: '#abcdef' },
    });
    expect(css).toContain('--brand-primary: #abcdef;');
  });
});
