/**
 * Plain path constants for the /wheel staff portal (SPIN-WHEEL-MODULE-PLAN §9 P3). Kept free of React / hook imports so
 * server pages can use them (same reason as app/scratch/scratch-paths.ts).
 */

/** Where staff are sent (menu items, landing). Redirects to WHEEL_HOME_PATH. */
export const WHEEL_PORTAL_PATH = '/wheel';
/** Home has its own path: a menu item at `/wheel` would be highlighted on every wheel page. */
export const WHEEL_HOME_PATH = '/wheel/home';
/** Results. The bare path opens the running campaign; each campaign is at /wheel/results/<id>. */
export const WHEEL_RESULTS_PATH = '/wheel/results';
/** Checking claims and sending gifts: Gifsy only. */
export const WHEEL_CLAIMS_PATH = '/wheel/claims';
/** The partner app's wheel page (the portal door, §4.3). */
export const PARTNER_SPIN_PATH = '/partner/spin';
