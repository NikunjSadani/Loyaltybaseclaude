/**
 * Owner decision D3 (KYC-GOV-REGISTRATION-DESIGN.md §9): an invoice issued on a GROUP GSTIN prints that GSTIN's
 * registered state as the place of supply. The API stores `placeOfSupply` (state name) + `placeOfSupplyStateCode`
 * in the invoice snapshot ONLY for such invoices — absent on every other invoice, which then renders unchanged.
 * `retailerState` stays the outlet's own address.
 */

export interface PlaceOfSupplySnapshot {
  placeOfSupply?: string | null;
  placeOfSupplyStateCode?: string | null;
}

/** "Place of supply: West Bengal (19)" — null when the snapshot carries no place of supply. */
export function placeOfSupplyLine(s: PlaceOfSupplySnapshot | null | undefined): string | null {
  const name = typeof s?.placeOfSupply === 'string' ? s.placeOfSupply.trim() : '';
  if (!name) return null;
  const code = typeof s?.placeOfSupplyStateCode === 'string' ? s.placeOfSupplyStateCode.trim() : '';
  return code ? `Place of supply: ${name} (${code})` : `Place of supply: ${name}`;
}
