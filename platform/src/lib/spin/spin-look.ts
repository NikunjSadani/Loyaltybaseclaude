/** Campaign settings → the wheel's look. The API stores colours under free names; the names below are the ones used. */
import {
  DEFAULT_SPIN_COLORS,
  GOLD_TIER_PALETTE,
  PLATINUM_TIER_PALETTE,
  tierPaletteFrom,
  type SpinBrand,
  type SpinBrandColors,
  type SpinTierLook,
} from '@/components/spin';
import type { CampaignView } from './spin-api';

/** Names the campaign's colours are read from. Capitals do not matter; other names are ignored. */
export const BRAND_COLOUR_NAMES = Object.keys(DEFAULT_SPIN_COLORS) as (keyof SpinBrandColors)[];
/** Names a tier's colours are read from. `main` alone is enough. */
export const TIER_COLOUR_NAMES = ['light', 'main', 'dark'] as const;

/** The only place that turns a stored image key into an address. Null for anything that is not a public wheel image. */
export function spinImageUrl(key: string | null | undefined): string | null {
  if (!key || !/^spin-public\/[A-Za-z0-9/_.-]+$/.test(key) || key.includes('..') || key.includes('//')) return null;
  return `/api/public/spin/images/${key}`;
}

function hexColours(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw && typeof raw === 'object') {
    for (const [name, value] of Object.entries(raw)) {
      if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) out[name.toLowerCase()] = value;
    }
  }
  return out;
}

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** `hex` moved towards white (255) or black (0) by `share`. */
function shade(hex: string, towards: 0 | 255, share: number): string {
  return `#${channels(hex)
    .map((c) => Math.round(c + (towards - c) * share).toString(16).padStart(2, '0'))
    .join('')}`;
}

function readableOn(hex: string): string {
  const [r, g, b] = channels(hex);
  return r * 0.299 + g * 0.587 + b * 0.114 > 160 ? '#1a1a1a' : '#ffffff';
}

export function brandOf(campaign: CampaignView | null): SpinBrand {
  if (!campaign) return {};
  const given = hexColours(campaign.look.colours);
  const colors: Partial<SpinBrandColors> = {};
  for (const name of BRAND_COLOUR_NAMES) {
    const value = given[name.toLowerCase()];
    if (value) colors[name] = value;
  }
  if (colors.primary) {
    colors.primaryMid ??= shade(colors.primary, 255, 0.15);
    colors.onPrimary ??= readableOn(colors.primary);
  }
  return {
    logoUrl: spinImageUrl(campaign.look.logoKey),
    logoAlt: campaign.name,
    backgroundUrl: spinImageUrl(campaign.look.backgroundKey),
    colors,
  };
}

/** A tier without colours of its own gets the gold look if it is called gold, and otherwise the brand-coloured one. */
export function tierLookOf(name: string, rawColours: unknown): SpinTierLook {
  const { light, main, dark } = hexColours(rawColours);
  if (main) return { name, palette: tierPaletteFrom(light ?? shade(main, 255, 0.35), main, dark ?? shade(main, 0, 0.3)) };
  return { name, palette: /gold/i.test(name) ? GOLD_TIER_PALETTE : PLATINUM_TIER_PALETTE };
}
