/**
 * /sc/[token] — public outlet scratch-card page (SCRATCH-CARD-MODULE-DESIGN.md §7.2, WP-W6). TENANT-SCOPED.
 *
 * Server component: reads the tenant the proxy resolved from the host (`x-tenant-slug`, client values stripped in
 * proxy.ts) and the read-only GET (M6 — no write, so link-preview crawlers change nothing). The API itself refuses a
 * token whose tenant ≠ the host's; this page ALSO compares the returned `clientSlug` and 404s on a mismatch.
 * No session, no RequireAuth, no app chrome. `referrer: no-referrer` (plus the proxy's Referrer-Policy header) keeps
 * the token out of `Referer` on the T&C link / CDN (M5). If the server-side read fails (network / 5xx) the page renders
 * the "couldn't load" screen with a Retry that re-reads through /api/public/scratch.
 */
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { appDisplayName } from '@/lib/platform/app-display-name';
import { getTenantConfig } from '@/lib/platform/server';
import { ScratchMicrosite } from '@/components/scratch/ScratchMicrosite';
import type { MicrositeInitial } from '@/components/scratch/scratch-public-api';
import { loadInitialView } from './load-initial-view';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Scratch & Win',
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
};

export default async function ScratchOutletPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const hostSlug = (await headers()).get('x-tenant-slug') ?? '';
  const initial: MicrositeInitial | 'NOT_FOUND' = await loadInitialView(token, hostSlug);
  if (initial === 'NOT_FOUND') notFound();
  // The client's uploaded colour wordmark. Only when the config really is this host's client (an unknown slug resolves
  // to the neutral default) — an outlet must never see another brand's logo.
  const config = await getTenantConfig();
  const src = config.slug === hostSlug ? config.branding.wordmarkColorUrl : undefined;
  const logo = src ? { src, alt: appDisplayName(config.branding) } : undefined;
  return <ScratchMicrosite token={token} initial={initial} logo={logo} />;
}
