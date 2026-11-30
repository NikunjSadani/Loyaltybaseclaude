/**
 * Outlet-page gradient (D23 — stored in the scratch campaign settings, no shared branding change). TENANT-SCOPED.
 * Only #RRGGBB values reach the CSS; anything else falls back to the default pink → lavender of the old app.
 */
export const DEFAULT_GRADIENT = { from: '#F8BBD0', to: '#D1C4E9' } as const;

const HEX = /^#[0-9a-fA-F]{6}$/;

export function gradientStyle(g: { from: string; to: string } | null | undefined): { background: string } {
  const ok = g && HEX.test(g.from) && HEX.test(g.to);
  const from = ok ? g.from : DEFAULT_GRADIENT.from;
  const to = ok ? g.to : DEFAULT_GRADIENT.to;
  return { background: `linear-gradient(135deg, ${from} 0%, ${to} 100%)` };
}
