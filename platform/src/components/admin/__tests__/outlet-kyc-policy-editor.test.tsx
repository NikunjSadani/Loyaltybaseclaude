/**
 * OKP — Gifsy console → Outlet types → KYC policy (SUBSTOCKIST-KYC.md §2).
 *
 * OKP1 owner (GIFSY_ADMIN): selector + template editor enabled; cheat-sheet lists every placeholder; live preview
 * OKP2 non-owner (GIFSY_STAFF): controls disabled with the reason, no Save button
 * OKP3 changing the policy PUTs { kycPolicy } only
 * OKP4 Save PUTs { approverDeclarationTemplate }; the server's 400 shows inline
 * OKP5 the section reads kycPolicy / template from the API and mounts the editor in the expanded card
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';
import { OutletKycPolicyEditor } from '../outlet-kyc-policy-editor';
import { OutletTypeConfigSection } from '../outlet-type-config-section';
import { DECLARATION_PLACEHOLDERS } from '@/lib/substockist-kyc';

const stored = { role: 'GIFSY_ADMIN' };
vi.mock('@/lib/auth-client', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth-client')>()),
  getStoredUser: () => ({ role: stored.role }),
}));

const res = (status: number, body: unknown) => Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });

function stub(put?: (body: Record<string, unknown>) => Promise<unknown>) {
  const puts: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      puts.push(body);
      return put ? put(body) : res(200, { success: true, data: { kycPolicy: body.kycPolicy ?? 'SUBSTOCKIST_ASM_DECLARATION', approverDeclarationTemplate: body.approverDeclarationTemplate ?? null } });
    }
    return res(200, { success: true, data: [] });
  }));
  return puts;
}

afterEach(() => { vi.unstubAllGlobals(); });
beforeEach(() => { stored.role = 'GIFSY_ADMIN'; });

const SS = { kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION' as const, approverDeclarationTemplate: null };

describe('OKP — KYC policy editor', () => {
  it('OKP1: owner gets the selector, editor, the full cheat-sheet and a live preview', () => {
    stub();
    render(<OutletKycPolicyEditor clientId="bajaj" outletTypeCode="SUB_STOCKIST" value={SS} isOwner onSaved={vi.fn()} />);
    expect(screen.getByLabelText('KYC policy')).not.toBeDisabled();
    const ta = screen.getByLabelText('Approver declaration text');
    expect(ta).not.toBeDisabled();
    const sheet = screen.getByTestId('kyc-decl-cheatsheet');
    for (const p of DECLARATION_PLACEHOLDERS) expect(sheet).toHaveTextContent(`{${p}}`);
    expect(DECLARATION_PLACEHOLDERS).toHaveLength(12);
    fireEvent.change(ta, { target: { value: 'I, {approverName} ({approverRole}), verified {outletName} on {date}. {bogus}' } });
    expect(screen.getByTestId('kyc-decl-preview')).toHaveTextContent('I, Ravi Kumar (Area Sales Manager), verified Shree Ganesh Traders on 23-Dec-2026. {bogus}');
    expect(screen.getByTestId('kyc-decl-unknown')).toHaveTextContent('{bogus}');
    expect(screen.getByTestId('kyc-decl-not-set')).toBeInTheDocument();
  });

  it('OKP2: non-owner — disabled, with the reason, no Save', () => {
    stub();
    render(<OutletKycPolicyEditor clientId="bajaj" outletTypeCode="SUB_STOCKIST" value={{ ...SS, approverDeclarationTemplate: 'Hi {approverName}' }} isOwner={false} onSaved={vi.fn()} />);
    expect(screen.getByTestId('kyc-policy-owner-only')).toHaveTextContent('Only a Gifsy Admin can change the KYC policy or the declaration text.');
    expect(screen.getByLabelText('KYC policy')).toBeDisabled();
    expect(screen.getByLabelText('Approver declaration text')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /save declaration text/i })).not.toBeInTheDocument();
  });

  it('OKP3: changing the policy PUTs { kycPolicy } only', async () => {
    const puts = stub();
    const onSaved = vi.fn();
    render(<OutletKycPolicyEditor clientId="bajaj" outletTypeCode="SUB_STOCKIST" value={{ kycPolicy: 'STANDARD', approverDeclarationTemplate: null }} isOwner onSaved={onSaved} />);
    await act(async () => { fireEvent.change(screen.getByLabelText('KYC policy'), { target: { value: 'SUBSTOCKIST_ASM_DECLARATION' } }); });
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(puts).toEqual([{ kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION' }]);
    expect(onSaved.mock.calls[0][0].kycPolicy).toBe('SUBSTOCKIST_ASM_DECLARATION');
  });

  it('OKP4: Save PUTs the template; the server 400 shows inline', async () => {
    const msg = 'Unknown placeholder(s) in the declaration text: {foo}. Allowed: {approverName}, …';
    const puts = stub(() => res(400, { success: false, error: msg }));
    render(<OutletKycPolicyEditor clientId="bajaj" outletTypeCode="SUB_STOCKIST" value={SS} isOwner onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Approver declaration text'), { target: { value: 'Hello {foo}' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /save declaration text/i })); });
    expect(await screen.findByRole('alert')).toHaveTextContent(msg);
    expect(puts).toEqual([{ approverDeclarationTemplate: 'Hello {foo}' }]);
  });

  it('OKP5: the section loads kycPolicy + template and mounts the editor in the expanded card', async () => {
    vi.stubGlobal('fetch', vi.fn(() => res(200, { success: true, data: [
      { clientId: 'bajaj', outletTypeCode: 'SSS', isEnabled: true, displayName: null, kycPolicy: 'STANDARD', approverDeclarationTemplate: null },
      { clientId: 'bajaj', outletTypeCode: 'WHOLESALER', isEnabled: true, displayName: null, kycPolicy: 'STANDARD', approverDeclarationTemplate: null },
      { clientId: 'bajaj', outletTypeCode: 'SUB_STOCKIST', isEnabled: true, displayName: null, kycPolicy: 'SUBSTOCKIST_ASM_DECLARATION',
        approverDeclarationTemplate: 'I, {approverName}, declare.', approverDeclarationPlaceholders: DECLARATION_PLACEHOLDERS },
      { clientId: 'bajaj', outletTypeCode: 'SSS_TOT', isEnabled: true, displayName: null, kycPolicy: 'STANDARD', approverDeclarationTemplate: null },
    ] })));
    render(<OutletTypeConfigSection clientId="bajaj" />);
    await waitFor(() => expect((globalThis.fetch as ReturnType<typeof vi.fn>)).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole('button', { name: /configure sub-stockist/i }));
    const ed = await screen.findByTestId('kyc-policy-SUB_STOCKIST');
    expect((screen.getByLabelText('KYC policy') as HTMLSelectElement).value).toBe('SUBSTOCKIST_ASM_DECLARATION');
    expect(screen.getByLabelText('Approver declaration text')).toHaveValue('I, {approverName}, declare.');
    expect(ed).toBeInTheDocument();
  });
});
