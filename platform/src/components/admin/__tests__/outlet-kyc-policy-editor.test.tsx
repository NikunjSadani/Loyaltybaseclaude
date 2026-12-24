/**
 * OKP — Gifsy console → Outlet types → KYC policy selector (SUBSTOCKIST-KYC.md §2).
 *
 * OKP1 owner (GIFSY_ADMIN): the selector is enabled with Standard / Sub-Stockist
 * OKP2 non-owner (GIFSY_STAFF): disabled, with the reason
 * OKP3 changing it PUTs { kycPolicy } only
 * OKP4 the server's error shows inline (403 / 400)
 * OKP5 the section reads kycPolicy from the API and mounts the selector in the expanded card (owner via stored role)
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';
import { OutletKycPolicyEditor } from '../outlet-kyc-policy-editor';
import { OutletTypeConfigSection } from '../outlet-type-config-section';

const stored = { role: 'GIFSY_ADMIN' };
vi.mock('@/lib/auth-client', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth-client')>()),
  getStoredUser: () => ({ role: stored.role }),
}));

const res = (status: number, body: unknown) => Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });

function stub(put?: (body: Record<string, unknown>) => Promise<unknown>) {
  const puts: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      puts.push(body);
      return put ? put(body) : res(200, { success: true, data: { kycPolicy: body.kycPolicy } });
    }
    return res(200, { success: true, data: [] });
  }));
  return puts;
}

afterEach(() => { vi.unstubAllGlobals(); });
beforeEach(() => { stored.role = 'GIFSY_ADMIN'; });

describe('OKP — KYC policy selector', () => {
  it('OKP1: owner gets an enabled selector with Standard / Sub-Stockist', () => {
    stub();
    render(<OutletKycPolicyEditor clientId="bajaj" outletTypeCode="SUB_STOCKIST" value="STANDARD" isOwner onSaved={vi.fn()} />);
    const sel = screen.getByLabelText('KYC policy') as HTMLSelectElement;
    expect(sel).not.toBeDisabled();
    expect([...sel.options].map((o) => [o.value, o.textContent])).toEqual([['STANDARD', 'Standard'], ['SUBSTOCKIST', 'Sub-Stockist']]);
    expect(screen.queryByTestId('kyc-policy-owner-only')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/declaration/i)).not.toBeInTheDocument();
  });

  it('OKP2: non-owner — disabled, with the reason', () => {
    stub();
    render(<OutletKycPolicyEditor clientId="bajaj" outletTypeCode="SUB_STOCKIST" value="SUBSTOCKIST" isOwner={false} onSaved={vi.fn()} />);
    expect(screen.getByLabelText('KYC policy')).toBeDisabled();
    expect(screen.getByTestId('kyc-policy-owner-only')).toHaveTextContent('Only a Gifsy Admin can change the KYC policy.');
  });

  it('OKP3: changing it PUTs { kycPolicy } only', async () => {
    const puts = stub();
    const onSaved = vi.fn();
    render(<OutletKycPolicyEditor clientId="bajaj" outletTypeCode="SUB_STOCKIST" value="STANDARD" isOwner onSaved={onSaved} />);
    await act(async () => { fireEvent.change(screen.getByLabelText('KYC policy'), { target: { value: 'SUBSTOCKIST' } }); });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('SUBSTOCKIST'));
    expect(puts).toEqual([{ kycPolicy: 'SUBSTOCKIST' }]);
  });

  it('OKP4: the server error shows inline and nothing is saved', async () => {
    stub(() => res(403, { success: false, error: 'Only a Gifsy Admin can change the KYC policy.' }));
    const onSaved = vi.fn();
    render(<OutletKycPolicyEditor clientId="bajaj" outletTypeCode="SUB_STOCKIST" value="STANDARD" isOwner onSaved={onSaved} />);
    await act(async () => { fireEvent.change(screen.getByLabelText('KYC policy'), { target: { value: 'SUBSTOCKIST' } }); });
    expect(await screen.findByRole('alert')).toHaveTextContent('Only a Gifsy Admin can change the KYC policy.');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('OKP5: the section loads kycPolicy and mounts the selector in the expanded card', async () => {
    vi.stubGlobal('fetch', vi.fn(() => res(200, { success: true, data: [
      { clientId: 'bajaj', outletTypeCode: 'SSS', isEnabled: true, displayName: null, kycPolicy: 'STANDARD' },
      { clientId: 'bajaj', outletTypeCode: 'WHOLESALER', isEnabled: true, displayName: null, kycPolicy: 'STANDARD' },
      { clientId: 'bajaj', outletTypeCode: 'SUB_STOCKIST', isEnabled: true, displayName: null, kycPolicy: 'SUBSTOCKIST' },
      { clientId: 'bajaj', outletTypeCode: 'SSS_TOT', isEnabled: true, displayName: null, kycPolicy: 'STANDARD' },
    ] })));
    render(<OutletTypeConfigSection clientId="bajaj" />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole('button', { name: /configure sub-stockist/i }));
    await screen.findByTestId('kyc-policy-SUB_STOCKIST');
    const sel = screen.getByLabelText('KYC policy') as HTMLSelectElement;
    expect(sel.value).toBe('SUBSTOCKIST');
    await waitFor(() => expect(sel).not.toBeDisabled()); // owner (stored GIFSY_ADMIN), read after mount
  });
});
