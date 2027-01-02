import type { CSSProperties } from 'react';
import type { SpinBrandColors, SpinTierPalette } from './types';

/** The original wheel's colours. */
export const DEFAULT_SPIN_COLORS: SpinBrandColors = {
  primary: 'hsl(300, 52%, 25%)',
  primaryMid: 'hsl(280, 60%, 35%)',
  accent: 'hsl(45, 100%, 60%)',
  onPrimary: '#ffffff',
  text: 'hsl(280, 50%, 15%)',
  mutedText: 'hsl(280, 20%, 45%)',
  muted: 'hsl(270, 20%, 95%)',
  border: 'hsl(270, 20%, 90%)',
  surface: 'hsl(270, 20%, 98%)',
};

const PRIMARY = 'var(--spin-primary)';
const ACCENT = 'var(--spin-accent)';
const PRIMARY_GRADIENT = 'var(--spin-primary-gradient)';

/** `color` at `percent` opacity. */
const fade = (color: string, percent: number) => `color-mix(in srgb, ${color} ${percent}%, transparent)`;

export const GOLD_TIER_PALETTE: SpinTierPalette = {
  icon: 'crown',
  pageEnd: 'rgba(120, 53, 15, 0.8)',
  glowA: 'rgba(251, 191, 36, 0.4)',
  glowB: 'rgba(234, 179, 8, 0.3)',
  sparkle: 'rgba(251, 191, 36, 0.8)',
  badgeFrom: 'rgba(251, 191, 36, 0.2)',
  badgeTo: 'rgba(234, 179, 8, 0.2)',
  badgeText: '#d97706',
  badgeBorder: '#fbbf24',
  spinsText: '#f59e0b',
  panelFrom: 'rgba(251, 191, 36, 0.3)',
  panelVia: 'rgba(234, 179, 8, 0.2)',
  panelTo: 'rgba(217, 119, 6, 0.3)',
  panelBorder: 'rgba(251, 191, 36, 0.5)',
  iconFrom: '#fbbf24',
  iconVia: '#eab308',
  iconTo: '#d97706',
  accentText: '#f59e0b',
  winWord: '#fbbf24',
  pointer: '#fbbf24',
  wheelGlowRgb: '251,191,36',
  wheelBorder: '#fbbf24',
  prizeFill: 'hsl(45, 93%, 47%)',
  prizeText: PRIMARY,
  segmentStroke: 'hsl(45, 93%, 40%)',
  button: 'linear-gradient(to right, #fbbf24, #eab308, #f59e0b)',
  buttonHover: 'linear-gradient(to right, #f59e0b, #eab308, #d97706)',
  buttonText: PRIMARY,
  giftPage: 'linear-gradient(to bottom right, #f59e0b, #eab308, #d97706)',
  giftGlow: 'rgba(255, 255, 255, 0.4)',
  giftSparkle: 'rgba(255, 255, 255, 0.7)',
  giftHeading: '#ffffff',
  giftIconBackground: 'linear-gradient(to bottom right, #ffffff, #fef3c7)',
  giftIcon: '#f59e0b',
  giftRing: '#ffffff',
  giftCheck: '#f59e0b',
  giftButtonText: '#d97706',
};

export const PLATINUM_TIER_PALETTE: SpinTierPalette = {
  icon: 'award',
  pageEnd: 'rgba(126, 34, 206, 0.8)',
  glowA: 'rgba(192, 132, 252, 0.4)',
  glowB: 'rgba(192, 132, 252, 0.3)',
  sparkle: null,
  badgeFrom: 'rgba(203, 213, 225, 0.2)',
  badgeTo: 'rgba(156, 163, 175, 0.2)',
  badgeText: '#475569',
  badgeBorder: '#94a3b8',
  spinsText: PRIMARY,
  panelFrom: 'rgba(216, 180, 254, 0.3)',
  panelVia: 'rgba(192, 132, 252, 0.2)',
  panelTo: 'rgba(168, 85, 247, 0.3)',
  panelBorder: 'rgba(192, 132, 252, 0.5)',
  iconFrom: '#d8b4fe',
  iconVia: '#c084fc',
  iconTo: '#a855f7',
  accentText: '#a855f7',
  winWord: '#cbd5e1',
  pointer: '#ffffff',
  wheelGlowRgb: '148,163,184',
  wheelBorder: '#ffffff',
  prizeFill: PRIMARY,
  prizeText: '#ffffff',
  segmentStroke: PRIMARY,
  button: PRIMARY_GRADIENT,
  buttonHover: PRIMARY_GRADIENT,
  buttonText: '#ffffff',
  giftPage: `linear-gradient(to bottom right, ${PRIMARY}, ${fade(PRIMARY, 90)}, ${fade(PRIMARY, 80)})`,
  giftGlow: fade(ACCENT, 30),
  giftSparkle: fade(ACCENT, 70),
  giftHeading: ACCENT,
  giftIconBackground: `linear-gradient(to bottom right, ${ACCENT}, #eab308)`,
  giftIcon: PRIMARY,
  giftRing: ACCENT,
  giftCheck: ACCENT,
  giftButtonText: PRIMARY,
};

/** Look for any other tier colour, laid out like the gold look. `light`, `main` and `dark` are 6-digit hex colours. */
export function tierPaletteFrom(light: string, main: string, dark: string): SpinTierPalette {
  const rgb = [1, 3, 5].map((i) => parseInt(light.slice(i, i + 2), 16));
  if (![light, main, dark].every((c) => /^#[0-9a-f]{6}$/i.test(c))) {
    throw new Error('tierPaletteFrom needs three 6-digit hex colours');
  }
  return {
    ...GOLD_TIER_PALETTE,
    icon: 'award',
    pageEnd: fade(dark, 80),
    glowA: fade(light, 40),
    glowB: fade(main, 30),
    sparkle: fade(light, 80),
    badgeFrom: fade(light, 20),
    badgeTo: fade(main, 20),
    badgeText: dark,
    badgeBorder: light,
    spinsText: dark,
    panelFrom: fade(light, 30),
    panelVia: fade(main, 20),
    panelTo: fade(dark, 30),
    panelBorder: fade(light, 50),
    iconFrom: light,
    iconVia: main,
    iconTo: dark,
    accentText: dark,
    winWord: light,
    pointer: light,
    wheelGlowRgb: rgb.join(','),
    wheelBorder: light,
    prizeFill: main,
    prizeText: '#ffffff',
    segmentStroke: dark,
    button: `linear-gradient(to right, ${main}, ${dark})`,
    buttonHover: dark,
    buttonText: '#ffffff',
    giftPage: `linear-gradient(to bottom right, ${main}, ${dark})`,
    giftIconBackground: `linear-gradient(to bottom right, #ffffff, ${light})`,
    giftIcon: dark,
    giftCheck: dark,
    giftButtonText: dark,
  };
}

/** The brand colours as CSS variables, set on the wheel's own root element only. */
export function brandVariables(colors: Partial<SpinBrandColors> | undefined): CSSProperties {
  const c = { ...DEFAULT_SPIN_COLORS };
  for (const key of Object.keys(c) as (keyof SpinBrandColors)[]) c[key] = colors?.[key] || c[key];
  return {
    '--spin-primary': c.primary,
    '--spin-accent': c.accent,
    '--spin-on-primary': c.onPrimary,
    '--spin-text': c.text,
    '--spin-muted-text': c.mutedText,
    '--spin-muted': c.muted,
    '--spin-border': c.border,
    '--spin-surface': c.surface,
    '--spin-primary-gradient': `linear-gradient(135deg, ${c.primary} 0%, ${c.primaryMid} 50%, ${c.primary} 100%)`,
  } as CSSProperties;
}

/** The tier colours as CSS variables (`pageEnd` becomes `--tier-page-end`). */
export function tierVariables(palette: SpinTierPalette): CSSProperties {
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(palette)) {
    if (value) vars[`--tier-${key.replace(/[A-Z]/g, (l) => `-${l.toLowerCase()}`)}`] = value;
  }
  return vars as CSSProperties;
}
