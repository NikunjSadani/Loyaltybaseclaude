import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCRATCH_UPI_REGEX, isValidScratchUpi, maskUpi, upiKeyOf } from './scratch-upi';

describe('scratch UPI rules (M5 shared regex, D4 key)', () => {
  it('uses EXACTLY the partner DTO UPI regex (drift guard — partner.dto.ts is not modified)', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'partner', 'dto', 'partner.dto.ts'), 'utf8');
    expect(src).toContain(`@Matches(${SCRATCH_UPI_REGEX.toString()}`);
  });

  it('accepts real VPAs and refuses junk', () => {
    for (const ok of ['9876543210@paytm', 'name.surname@ybl', 'ab@ok1']) expect(isValidScratchUpi(ok)).toBe(true);
    for (const bad of ['', 'a@ybl', 'name@', '@ybl', 'name@1bank', 'na me@ybl', 'name@ybl.com', 'x'.repeat(101) + '@ybl']) {
      expect(isValidScratchUpi(bad)).toBe(false);
    }
  });

  it('key = lower(trim()) so case variants collide (per-campaign uniqueness)', () => {
    expect(upiKeyOf('  Name@YBL ')).toBe('name@ybl');
  });

  it('masks the local part, keeps the handle', () => {
    expect(maskUpi('9876543210@paytm')).toBe('98******10@paytm');
    expect(maskUpi('ab@ybl')).toBe('a*@ybl');
    expect(maskUpi(null)).toBeNull();
  });
});
