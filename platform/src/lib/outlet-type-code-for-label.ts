/**
 * The admin outlet list carries the type's DISPLAY label (`displayName ?? code` — Bajaj "RLP", Deoleo "SSS"), but
 * code-keyed lookups (e.g. the badge colour map) need the stable CODE. Resolve the label back via the tenant's enabled
 * types; a value that is already a code (no override — Deoleo) or is not in the list is returned unchanged.
 */
export function outletTypeCodeForLabel(value: string, types: ReadonlyArray<{ code: string; label: string }>): string {
  if (!value) return value;
  if (types.some((t) => t.code === value)) return value;
  return types.find((t) => t.label === value)?.code ?? value;
}
