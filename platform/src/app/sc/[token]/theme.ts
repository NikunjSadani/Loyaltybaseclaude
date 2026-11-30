/**
 * Outlet-page gradient (D23 — stored in the scratch campaign settings, no shared branding change). TENANT-SCOPED.
 * Only #RRGGBB values reach the CSS; anything else falls back to the default pink → lavender of the old app.
 *
 * Readability (UI/UX audit): text drawn straight on the gradient (headings, counters, footer) is dark purple or
 * white, whichever keeps the better WCAG contrast against BOTH ends of the gradient — so any saved gradient stays
 * readable. The setup screen warns when even the better choice is below 4.5 : 1.
 */
export const DEFAULT_GRADIENT = { from: '#F8BBD0', to: '#D1C4E9' } as const;

const HEX = /^#[0-9a-fA-F]{6}$/;

/** Dark text used on light gradients (Tailwind purple-900) and white for dark ones. */
export const DARK_TEXT = '#581C87';
export const LIGHT_TEXT = '#FFFFFF';
/** WCAG AA for normal-size text. */
export const MIN_TEXT_CONTRAST = 4.5;

export function isHexColour(v: unknown): v is string {
  return typeof v === 'string' && HEX.test(v);
}

/** The gradient that actually reaches the page: both stops valid, or the default. */
export function safeGradient(g: { from: string; to: string } | null | undefined): { from: string; to: string } {
  return g && isHexColour(g.from) && isHexColour(g.to) ? { from: g.from, to: g.to } : { ...DEFAULT_GRADIENT };
}

export function gradientStyle(g: { from: string; to: string } | null | undefined): { background: string } {
  const { from, to } = safeGradient(g);
  return { background: `linear-gradient(135deg, ${from} 0%, ${to} 100%)` };
}

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance of a #RRGGBB colour (0 = black, 1 = white). */
export function relativeLuminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export type TextTone = 'dark' | 'light';

/**
 * Which text colour reads best on this gradient, and its WORST contrast across the two stops (the text can sit
 * anywhere on the gradient). Invalid input is judged as the default gradient — the one the page will show.
 */
export function gradientReadability(g: { from: string; to: string } | null | undefined): { tone: TextTone; ratio: number } {
  const { from, to } = safeGradient(g);
  const dark = Math.min(contrastRatio(DARK_TEXT, from), contrastRatio(DARK_TEXT, to));
  const light = Math.min(contrastRatio(LIGHT_TEXT, from), contrastRatio(LIGHT_TEXT, to));
  return dark >= light ? { tone: 'dark', ratio: dark } : { tone: 'light', ratio: light };
}

/** Tailwind classes for text drawn directly on the gradient. */
export const TONE_TEXT: Record<TextTone, { strong: string; soft: string }> = {
  dark: { strong: 'text-purple-900', soft: 'text-purple-900/80' },
  light: { strong: 'text-white', soft: 'text-white/90' },
};
