/**
 * outletTypeCodeForLabel — the admin outlet list sends the type LABEL (displayName ?? code); the row badge colour map
 * is keyed by CODE. Bajaj (RLP/BSC) must resolve back to SSS/WHOLESALER; Deoleo (label === code) is unchanged.
 */
import { describe, expect, it } from 'vitest';
import { outletTypeCodeForLabel } from '@/lib/outlet-type-code-for-label';

const BAJAJ = [
  { code: 'SSS', label: 'RLP' },
  { code: 'WHOLESALER', label: 'BSC' },
];
const DEOLEO = [
  { code: 'SSS', label: 'SSS' },
  { code: 'WHOLESALER', label: 'WHOLESALER' },
];

describe('outletTypeCodeForLabel', () => {
  it('Bajaj: a label resolves to its code', () => {
    expect(outletTypeCodeForLabel('RLP', BAJAJ)).toBe('SSS');
    expect(outletTypeCodeForLabel('BSC', BAJAJ)).toBe('WHOLESALER');
  });
  it('no override (Deoleo): the code is returned unchanged', () => {
    expect(outletTypeCodeForLabel('SSS', DEOLEO)).toBe('SSS');
    expect(outletTypeCodeForLabel('WHOLESALER', DEOLEO)).toBe('WHOLESALER');
  });
  it('a value that is already a code wins; unknown / empty / types not loaded yet → unchanged', () => {
    expect(outletTypeCodeForLabel('SSS', BAJAJ)).toBe('SSS');
    expect(outletTypeCodeForLabel('PLATINUM', BAJAJ)).toBe('PLATINUM');
    expect(outletTypeCodeForLabel('', BAJAJ)).toBe('');
    expect(outletTypeCodeForLabel('RLP', [])).toBe('RLP');
  });
});
