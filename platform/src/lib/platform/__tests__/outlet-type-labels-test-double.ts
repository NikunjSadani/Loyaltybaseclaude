/**
 * Test double for `useOutletTypeLabels` (NOT a test file — imported by surface tests).
 *
 * Usage in a test file:
 *   vi.mock('@/lib/platform/use-outlet-type-labels', async () =>
 *     (await import('@/lib/platform/__tests__/outlet-type-labels-test-double')).outletTypeLabelsModule);
 *   import { setOutletTypeOverrides } from '@/lib/platform/__tests__/outlet-type-labels-test-double';
 *
 * Same contract as the real hook: `label(code, fallback)` = the tenant override if present, else the caller's
 * fallback. The override map starts EMPTY (= a tenant with no displayName, e.g. Deoleo), so every existing test in a
 * file that adopts this double keeps asserting the byte-identical no-override case.
 */
const state: { overrides: Map<string, string> } = { overrides: new Map() };

/** A Bajaj-like override map (SSS→RLP, WHOLESALER→BSC). */
export const BAJAJ_OVERRIDES: ReadonlyArray<[string, string]> = [['SSS', 'RLP'], ['WHOLESALER', 'BSC']];

export function setOutletTypeOverrides(entries: ReadonlyArray<[string, string]>): void {
  state.overrides = new Map(entries);
}

export function resetOutletTypeOverrides(): void {
  state.overrides = new Map();
}

function useOutletTypeLabels() {
  const overrides = state.overrides;
  return {
    overrides,
    types: [],
    label: (code: string, fallback: string) => overrides.get(code) ?? fallback,
    loading: false,
  };
}

export const outletTypeLabelsModule = { useOutletTypeLabels };
