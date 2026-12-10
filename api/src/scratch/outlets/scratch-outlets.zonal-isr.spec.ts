// ZTMSE (owner-approved ⚠️ PLATFORM-WIDE 2026-12-10): the scratch outlet "ISR ID" mapping can never point at a zonal
// admin — the existing ISR-only rule (login role SALES_ISR) refuses it with a message naming the code.
import { resolveIsrCode } from './scratch-outlets.service';

const cand = (role: string) => ({
  id: 'zt1',
  employeeCode: 'ZT1',
  isActive: true,
  deletedAt: null,
  user: { name: 'Tara', role, status: 'ACTIVE', deletedAt: null },
});

describe('scratch outlet ISR mapping × zonal admin', () => {
  it('a ZONAL_ADMIN code is refused, naming the code', () => {
    const r = resolveIsrCode('ZT1', [cand('ZONAL_ADMIN')] as never);
    expect(r).toEqual({ error: expect.stringMatching(/^ISR ID "ZT1" \(.*\) is not an ISR — only an ISR .* can be mapped to an outlet\. Not applied\.$/) });
  });
  it('a real ISR still resolves (unchanged)', () => {
    expect(resolveIsrCode('ZT1', [cand('SALES_ISR')] as never)).toMatchObject({ salesUserId: 'zt1' });
  });
});
