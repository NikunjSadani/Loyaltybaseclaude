/**
 * Cross-tab outlet key (owner rule: an outlet switch in another tab shows the session-change notice).
 * localStorage `activePartnerKey` = the selected partner id, or `own`; written only on an explicit in-tab switch and
 * seeded once at the first landing after login (key absent); removed on logout; a storage failure never breaks a switch.
 */
import { renderHook, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const setActivePartnerMock = vi.fn();
vi.mock('@/lib/active-partner-actions', () => ({ setActivePartner: (id: string | null) => setActivePartnerMock(id) }));

import {
  ACTIVE_PARTNER_KEY, __resetActivePartnerKeyForTests, activePartnerKeyValue, switchActivePartner, usePartnerIdentity,
} from '@/lib/partner-identity';

const OUTLETS = [
  { partnerId: 'cp-own', outletId: 'o1', outletCode: 'A', outletName: 'Own', businessName: 'Own', ownerName: 'X', isOwnLogin: true },
  { partnerId: 'cp-2', outletId: 'o2', outletCode: 'B', outletName: 'Sib', businessName: 'Sib', ownerName: 'X', isOwnLogin: false },
];
function me(data: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ data }) })));
}

beforeEach(() => {
  vi.clearAllMocks();
  setActivePartnerMock.mockResolvedValue({ success: true });
  localStorage.clear();
  __resetActivePartnerKeyForTests();
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

describe('activePartnerKey', () => {
  it('the key name and value format', () => {
    expect(ACTIVE_PARTNER_KEY).toBe('activePartnerKey');
    expect(activePartnerKeyValue(null)).toBe('own');
    expect(activePartnerKeyValue('cp-2')).toBe('cp-2');
  });

  it('switchActivePartner success writes it (the picker / switcher / group overview all go through it)', async () => {
    await switchActivePartner('cp-2');
    expect(localStorage.getItem('activePartnerKey')).toBe('cp-2');
    await switchActivePartner(null); // group overview → own
    expect(localStorage.getItem('activePartnerKey')).toBe('own');
  });

  it('a failed switch writes nothing', async () => {
    setActivePartnerMock.mockRejectedValue(new Error('network'));
    await expect(switchActivePartner('cp-2')).rejects.toThrow();
    expect(localStorage.getItem('activePartnerKey')).toBeNull();
  });

  it('a storage failure never breaks a switch', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceeded'); });
    await expect(switchActivePartner('cp-2')).resolves.toBeUndefined();
    expect(setActivePartnerMock).toHaveBeenCalledWith('cp-2');
  });

  it('first landing after login (key absent) seeds the REAL outlet once', async () => {
    me({ businessName: 'Sib', activePartnerId: 'cp-2', operableOutlets: OUTLETS });
    const a = renderHook(() => usePartnerIdentity());
    await waitFor(() => expect(a.result.current.loading).toBe(false));
    expect(localStorage.getItem('activePartnerKey')).toBe('cp-2');
  });

  it('a LATE /partner/me reply writes nothing (never an older outlet back over a newer switch)', async () => {
    await switchActivePartner('cp-2'); // the newer in-tab switch
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    me({ businessName: 'Own', activePartnerId: 'cp-own', operableOutlets: OUTLETS }); // reply for the OLD outlet
    const { result } = renderHook(() => usePartnerIdentity());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(setItem.mock.calls.filter(([k]) => k === 'activePartnerKey')).toEqual([]);
    expect(localStorage.getItem('activePartnerKey')).toBe('cp-2');
  });

  it('the own outlet picked by id is written as own (own id learnt from /partner/me)', async () => {
    localStorage.setItem('activePartnerKey', 'cp-2');
    me({ businessName: 'Sib', activePartnerId: 'cp-2', operableOutlets: OUTLETS });
    const { result } = renderHook(() => usePartnerIdentity());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await switchActivePartner('cp-own');
    expect(localStorage.getItem('activePartnerKey')).toBe('own');
  });

  it('stale cookie self-heal: the backend degraded to own → key own (both from /partner/me and the heal)', async () => {
    me({ businessName: 'Own', activePartnerId: 'cp-own', activeSelectorInvalid: true, operableOutlets: OUTLETS });
    const { result } = renderHook(() => usePartnerIdentity());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await waitFor(() => expect(setActivePartnerMock).toHaveBeenCalledWith(null));
    expect(localStorage.getItem('activePartnerKey')).toBe('own');
  });

  it('a single-outlet login is always `own` (never its raw id)', async () => {
    me({ businessName: 'Solo', activePartnerId: 'cp-solo', operableOutlets: [] });
    const { result } = renderHook(() => usePartnerIdentity());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(localStorage.getItem('activePartnerKey')).toBe('own');
  });
});
