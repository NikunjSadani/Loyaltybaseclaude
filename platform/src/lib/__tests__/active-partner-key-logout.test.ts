/** Logout removes the cross-tab outlet key (`activePartnerKey`): the `active_partner_id` cookie was just cleared. */
import { vi, describe, it, expect } from 'vitest';

vi.mock('@/lib/auth-actions', () => ({
  logoutAction: vi.fn().mockResolvedValue({ success: true }),
  assumeTenantAction: vi.fn(),
  exitTenantAction: vi.fn(),
}));
vi.mock('@/lib/pwa/push', () => ({ unsubscribeFromPush: vi.fn().mockResolvedValue(undefined) }));

import { logout } from '@/lib/auth-client';

describe('logout → activePartnerKey removed', () => {
  it('removes the key with the user', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'p-1' }));
    localStorage.setItem('activePartnerKey', 'cp-2');
    await logout({ force: true });
    expect(localStorage.getItem('activePartnerKey')).toBeNull();
    expect(localStorage.getItem('user')).toBeNull();
  });
});
