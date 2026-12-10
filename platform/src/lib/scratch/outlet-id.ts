/**
 * Where an outlet with no ID yet shows its ID ("Outlet beats + ISR mapping", owner 2026-12-07 — a rep added it with only a
 * name + beat; head office gives it its ID later). Standalone so every scratch page can import it (no API module).
 *
 * Three shapes, one source of truth (owner 2026-12-10 — "ID — (new, no ID yet)" read clumsily):
 *  - `outletIdLabel`  — a bare Outlet ID cell / export column: the code, or "— (new, no ID yet)" (same text the server's
 *                       `outletIdDisplay` puts in its files, so screen and download agree).
 *  - `outletIdLine`   — the ID line of ONE outlet card (chosen outlet, success box): "ID A1", or
 *                       "New outlet — ID to be added by head office".
 *  - `outletListLabel`— an outlet named in a list / sentence: "Name (A1)", or "Name (new outlet, no ID yet)"; extra bits
 *                       (e.g. "ref R1") go inside the same brackets.
 */
export const NO_OUTLET_ID_LABEL = '— (new, no ID yet)';
export const NEW_OUTLET_ID_PENDING = 'New outlet — ID to be added by head office';
export const NEW_OUTLET_NO_ID = 'new outlet, no ID yet';

const clean = (s: string | null | undefined): string => (s ?? '').trim();

export const outletIdLabel = (code: string | null | undefined): string => (code ? code : NO_OUTLET_ID_LABEL);

/** True when a value is (or contains only) the server's no-ID display text — map it on the platform, never show it raw. */
export const isNoOutletIdText = (s: string | null | undefined): boolean => clean(s) === NO_OUTLET_ID_LABEL;

/** The ID line of one outlet card: "ID A1" or "New outlet — ID to be added by head office". */
export const outletIdLine = (code: string | null | undefined): string => {
  const c = clean(code);
  return c && !isNoOutletIdText(c) ? `ID ${c}` : NEW_OUTLET_ID_PENDING;
};

/**
 * An outlet in a list or sentence: "Ravi Kirana (A1)", "Ravi Kirana (new outlet, no ID yet)", "A1" (no name),
 * "New outlet, no ID yet" (neither), and with extras "Ravi Kirana (A1, ref R1)". A name that is itself the server's
 * no-ID text counts as no name.
 */
export function outletListLabel(
  name: string | null | undefined,
  code: string | null | undefined,
  ...extras: Array<string | null | undefined | false>
): string {
  const n = isNoOutletIdText(name) ? '' : clean(name);
  const c = isNoOutletIdText(code) ? '' : clean(code);
  const more = extras.filter((x): x is string => !!x);
  if (c) {
    if (!n) return more.length ? `${c} (${more.join(', ')})` : c;
    return `${n} (${[c, ...more].join(', ')})`;
  }
  if (!n) return more.length ? `New outlet, no ID yet (${more.join(', ')})` : 'New outlet, no ID yet';
  return `${n} (${[NEW_OUTLET_NO_ID, ...more].join(', ')})`;
}
