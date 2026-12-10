/**
 * Plain path constants for the /scratch portal. Kept free of React / hook imports on purpose: the server-rendered
 * redirect pages (`/scratch`, `/scratch/setup`) import them, and pulling `scratch-nav.ts` (→ `lib/scratch/me.ts`, which
 * uses hooks) into a Server Component fails `next build` (staging deploy #857, 2026-12-07).
 */
export const SCRATCH_HOME_PATH = '/scratch/home';
/** The old dashboard — "Summary" in the menu (owner 2026-12-07). */
export const SCRATCH_DASHBOARD_PATH = '/scratch/dashboard';
export const SCRATCH_SETUP_HOME = '/scratch/setup/campaigns';
/**
 * The client admin's outlet-list screen (owner 2026-12-07). Same page as /scratch/setup/outlets (Gifsy's Setup screen),
 * at its own path so the menu highlight rule holds: `/scratch/setup` (Gifsy's Setup item) is a prefix of
 * `/scratch/setup/outlets`, so an "Outlet list" item there would light up together with Setup.
 */
export const SCRATCH_OUTLETS_PATH = '/scratch/outlets';
/**
 * The shared Employee Hierarchy admin page. The ONLY /admin page a scratch-only tenant's CLIENT_ADMIN may open (the
 * admin layout renders it without the loyalty menus + a "Back to scratch cards" link — lib/scratch-landing.tsx).
 */
export const ADMIN_HIERARCHY_PATH = '/admin/hierarchy';
/** `?from=` value the scratch menu adds when it opens an /admin page (the admin layout then offers the way back). */
export const FROM_SCRATCH_PARAM = 'from';
export const FROM_SCRATCH_VALUE = 'scratch';
/**
 * The scratch menu's link to the hierarchy page. `?from=scratch` lets the admin layout show "← Back to scratch cards"
 * for a CLIENT_ADMIN of a tenant that has scratch cards but is NOT scratch-only (they land in the full admin).
 */
export const ADMIN_HIERARCHY_FROM_SCRATCH = `${ADMIN_HIERARCHY_PATH}?${FROM_SCRATCH_PARAM}=${FROM_SCRATCH_VALUE}`;
/**
 * The shared Downloads page (the caller's own background files: bulk-allocation results, payment-apply results, …).
 * A scratch-only tenant's CLIENT_ADMIN may open it (lib/scratch-landing.tsx SCRATCH_ONLY_ADMIN_PAGES).
 */
export const ADMIN_DOWNLOADS_PATH = '/admin/downloads';
/** The scratch menu's link to Downloads — `?from=scratch` as for the hierarchy page (mixed tenant: the way back). */
export const ADMIN_DOWNLOADS_FROM_SCRATCH = `${ADMIN_DOWNLOADS_PATH}?${FROM_SCRATCH_PARAM}=${FROM_SCRATCH_VALUE}`;
/** The /admin pages the scratch menu opens with `?from=scratch` (the admin layout offers "← Back to scratch cards"). */
export const ADMIN_PAGES_FROM_SCRATCH: readonly string[] = [ADMIN_HIERARCHY_PATH, ADMIN_DOWNLOADS_PATH];
