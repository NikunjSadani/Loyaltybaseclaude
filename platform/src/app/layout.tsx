import type { Metadata, Viewport } from 'next';
import { Inter } from 'next/font/google';
import { headers } from 'next/headers';
import './globals.css';
import { ToastProvider } from '@/components/ui/toast';
import { getTenantConfig, getBrandStyle, isScratchOnlyTenant, isSpinOnlyTenant } from '@/lib/platform/server';
import { resolveFaviconIcoHref } from '@/lib/platform/favicon';
import { ClientConfigProvider } from '@/lib/platform/client-config-context';
import PwaHead from '@/components/pwa/PwaHead';
import ServiceWorkerRegister from '@/components/pwa/ServiceWorkerRegister';
import InstallPrompt from '@/components/pwa/InstallPrompt';
import PushSubscriptionManager from '@/components/pwa/PushSubscriptionManager';
import InstallBeacon from '@/components/pwa/InstallBeacon';
import SessionExpiryGuard from '@/components/auth/SessionExpiryGuard';
import ClientMediumHeader from '@/components/pwa/ClientMediumHeader';
import StaleDeploymentGuard from '@/components/StaleDeploymentGuard';
import PermissionDeniedToast from '@/components/rbac/permission-denied-toast';
import { pwaAppName, type PwaScope } from '@/lib/pwa/manifest';
import { appDisplayName } from '@/lib/platform/app-display-name';
import { pageIdentityMeta, META_SESSION_USER, META_SESSION_TENANT, META_SESSION_PARTNER } from '@/lib/page-identity-meta';

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-inter',
  display: 'swap',
});

export async function generateMetadata(): Promise<Metadata> {
  const config = await getTenantConfig();
  // A per-client app name (e.g. "Bajaj Loyalty Club") IS the tab title; the description
  // keeps the company name. Unset → the legacy displayName-based title, unchanged.
  const appName = config.branding.appName?.trim();
  if (appName) {
    return {
      title: { default: appName, template: `%s | ${appName}` },
      description: `${config.branding.displayName} Trade Loyalty Platform — earn points, track targets, and redeem rewards.`,
    };
  }
  return {
    title: {
      default: `${config.branding.displayName} Trade Loyalty Platform`,
      template: `%s | ${config.branding.displayName} Loyalty`,
    },
    description: `${config.branding.displayName} Trade Loyalty Platform — earn points, track targets, and redeem rewards.`,
  };
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  // Extend under the iOS notch/home-indicator so an installed PWA can use the safe area.
  viewportFit: 'cover',
  // themeColor is now dynamic — set via <meta> in head below
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const config = await getTenantConfig();
  const brandStyle = getBrandStyle(config);
  // After getTenantConfig (it warms the snapshot this reads).
  const noLoyaltyApp = (await isScratchOnlyTenant()) || (await isSpinOnlyTenant());

  // Resolve the active portal from the path (proxy injects x-pathname). PWA install
  // metadata is only emitted for the installable shells — /sales and /partner — never
  // for /admin or /gifsy (desktop-operator tools, explicitly out of PWA scope).
  const requestHeaders = await headers();
  const pathname = requestHeaders.get('x-pathname') ?? '';
  // ⚠️ PLATFORM-WIDE (owner-approved 2026-12-12) — expected-identity check: who this DOCUMENT was rendered for (from
  // the proxy's verified-token headers; no cookie read, no extra dynamic API — headers() was already used here).
  const identity = pageIdentityMeta(requestHeaders);
  const pwaScope: PwaScope | null = pathname.startsWith('/sales')
    ? 'sales'
    : pathname.startsWith('/partner')
      ? 'partner'
      : null;

  return (
    <html lang="en" className={`${inter.variable} h-full antialiased overflow-x-clip`}>
      <head>
        {/* Inject per-tenant CSS variables — drives all brand colours.
            brandStyle is sanitised at the source (buildCssVariables, AF-9): the
            only raw-interpolated value is the primaryColor, hard-guarded to a
            6-digit hex, so this sink cannot be broken out of. */}
        <style dangerouslySetInnerHTML={{ __html: brandStyle }} />
        <meta name="theme-color" content={config.branding.primaryColor} />
        {/* Per-tenant browser-tab favicon — the tenant's brand mark (same art as
            the installed-app icons). A console-provisioned tenant (§A-DOMAIN, no
            committed static assets under public/icons/<slug>/) has an uploaded
            faviconUrl served by the public /api/public/branding-assets route → prefer it. A legacy in-code tenant's
            faviconUrl is a local /favicons/<slug>.ico path that was never committed
            (real art lives at /icons/<slug>/favicon.ico) → fall back to the static
            slug path. See resolveFaviconIcoHref. The 192 png stays slug-based (no
            branding png field); a DB-only tenant simply has no 192 icon — the .ico
            is the browser-tab favicon. */}
        <link rel="icon" href={resolveFaviconIcoHref(config.branding.faviconUrl, config.slug)} sizes="any" />
        <link rel="icon" type="image/png" sizes="192x192" href={`/icons/${config.slug}/icon-192.png`} />
        {/* PWA install meta (manifest + iOS) — only for the /sales + /partner shells */}
        {pwaScope && <PwaHead scope={pwaScope} />}
        {/* Scratch-only and wheel-only clients have no /sales or /partner app: just the icon an iPhone uses when someone saves the site
            to the home screen (Android uses the 192 png above). Every other client is unchanged. */}
        {noLoyaltyApp && !pwaScope && <link rel="apple-touch-icon" href={`/icons/${config.slug}/apple-touch-icon-180.png`} />}
        {/* Expected identity (lib/page-identity-meta.ts): read ONCE per document by lib/page-identity.ts and sent
            with every write, so a save from this page after another sign-in / brand / outlet switch in another tab
            is refused by the API (409 SESSION_IDENTITY_CHANGED). Ids only; absent on signed-out pages. */}
        {identity && <meta name={META_SESSION_USER} content={identity.user} />}
        {identity && <meta name={META_SESSION_TENANT} content={identity.tenant} />}
        {identity?.partner && <meta name={META_SESSION_PARTNER} content={identity.partner} />}
      </head>
      <body
        suppressHydrationWarning
        className="min-h-full flex flex-col bg-gray-50 text-gray-900 font-sans overflow-x-clip"
      >
        <ClientConfigProvider config={config}>
          <ToastProvider>
            {children}
            {/* RBAC Option-X P6: turns a global /api 403 into a clear "no permission"
                toast (staff-scoped). Inside ToastProvider so it can raise toasts. */}
            <PermissionDeniedToast />
          </ToastProvider>
        </ClientConfigProvider>
        {/* Usage Report: tags every same-origin /api call with X-Client-Medium (installed app vs
            browser). Its fetch patch installs at module load — before any page request. All tenants. */}
        <ClientMediumHeader />
        {/* Bounce to /auth/login on any /api 401 (expired/invalid token) instead of
            surfacing a cryptic "Invalid token" / blank data. App-wide. */}
        <SessionExpiryGuard />
        {/* Self-heal the Next "Failed to find Server Action" deploy-skew error (a tab open
            across a deploy) with a guarded one-shot reload; app-wide, catches uncaught cases. */}
        <StaleDeploymentGuard />
        {/* PWA components self-gate on their NEXT_PUBLIC_* flag (default OFF) OR the
            tenant being Bajaj (tenantSlug) — so Bajaj gets the installed-app + push UX
            on, every other tenant stays exactly as before. Plus /sales|/partner scope. */}
        <ServiceWorkerRegister tenantSlug={config.slug} />
        {/* PWA install prompt — centered modal; Bajaj or NEXT_PUBLIC_PWA_INSTALL_ENABLED. */}
        <InstallPrompt tenantSlug={config.slug} />
        {/* PWA push opt-in — Bajaj auto-asks at login (gesture-required browsers fall back
            to the in-app Enable prompt); other tenants gate on NEXT_PUBLIC_PWA_PUSH_ENABLED. */}
        {/* appName = the installed app's name from the install manifest (pwaAppName — same value as the manifest
            name/short_name, e.g. "Bajaj Consumer Care Ltd Sales" on /sales), so the Bajaj reminder's phone-Settings
            steps name what the phone lists. Not hard-coded. */}
        <PushSubscriptionManager
          tenantSlug={config.slug}
          appName={pwaScope ? pwaAppName(config, pwaScope) : appDisplayName(config.branding)}
        />
        {/* PWA install telemetry — Bajaj or NEXT_PUBLIC_PWA_INSTALL_ENABLED; no UI. */}
        <InstallBeacon tenantSlug={config.slug} />
      </body>
    </html>
  );
}
