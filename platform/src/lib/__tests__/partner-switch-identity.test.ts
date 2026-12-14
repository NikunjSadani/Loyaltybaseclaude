/**
 * Expected-identity check × partner outlet switch IN THIS TAB (picker → router.push, no full page load): the page's
 * expected outlet moves with it, so this tab's own writes are not refused; a failed switch moves nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const setActivePartner = vi.fn();
vi.mock('@/lib/active-partner-actions', () => ({ setActivePartner: (id: string | null) => setActivePartner(id) }));

import { switchActivePartner } from '@/lib/partner-identity';
import { __resetPageIdentityForTests, getPageIdentity, registerPageIdentity } from '@/lib/page-identity';

beforeEach(() => {
  __resetPageIdentityForTests();
  setActivePartner.mockReset();
  registerPageIdentity({ userId: 'p-1', tenant: 'bajaj', partner: 'own' });
});

describe('switchActivePartner → expected outlet', () => {
  it('a successful switch moves the expected outlet; back to own (null) → own', async () => {
    setActivePartner.mockResolvedValue({ success: true });
    await switchActivePartner('cp-2');
    expect(getPageIdentity().partner).toBe('cp-2');
    await switchActivePartner(null);
    expect(getPageIdentity().partner).toBe('own');
  });

  it('a failed switch (server action threw) leaves the expected outlet as it was', async () => {
    setActivePartner.mockRejectedValue(new Error('network'));
    await expect(switchActivePartner('cp-2')).rejects.toThrow('network');
    expect(getPageIdentity().partner).toBe('own');
  });
});
