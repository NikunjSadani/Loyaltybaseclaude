/**
 * Where an outlet with no ID yet shows its ID ("Outlet beats + ISR mapping", owner 2026-12-07 — a rep added it with only a
 * name + beat; head office gives it its ID later). Standalone so every scratch page can import it (no API module).
 */
export const NO_OUTLET_ID_LABEL = '— (new, no ID yet)';
export const outletIdLabel = (code: string | null | undefined): string => (code ? code : NO_OUTLET_ID_LABEL);
