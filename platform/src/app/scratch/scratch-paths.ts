/**
 * Plain path constants for the /scratch portal. Kept free of React / hook imports on purpose: the server-rendered
 * redirect pages (`/scratch`, `/scratch/setup`) import them, and pulling `scratch-nav.ts` (→ `lib/scratch/me.ts`, which
 * uses hooks) into a Server Component fails `next build` (staging deploy #857, 2026-12-07).
 */
export const SCRATCH_HOME_PATH = '/scratch/home';
/** The old dashboard — "Summary" in the menu (owner 2026-12-07). */
export const SCRATCH_DASHBOARD_PATH = '/scratch/dashboard';
export const SCRATCH_SETUP_HOME = '/scratch/setup/campaigns';
