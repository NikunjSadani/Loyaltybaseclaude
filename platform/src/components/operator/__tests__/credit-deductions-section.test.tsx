/// <reference types="vitest/globals" />
/**
 * Gifsy console → client → "Credits upload deductions" (owner decision 2026-12-21).
 *   CDS-1 reads THIS client's state (GET …/clients/<slug>/credit-deductions) and shows label + one-line effect + ON/OFF.
 *   CDS-2 turning ON asks for confirmation naming the client + effect; Cancel → no PUT.
 *   CDS-3 confirm → PUT { enabled: true } (strict JSON boolean) → new state + success note + last change.
 *   CDS-4 turning OFF confirms with the OFF effect → PUT { enabled: false }.
 *   CDS-5 API refusal → the API's message + "not changed", state re-read (no guessed state); load failure → loud error + Retry.
 *   CDS-6 no reply → "may or may not have been saved" + re-read.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import { CreditDeductionsSection, CREDIT_DEDUCTIONS_LABEL } from '../credit-deductions-section';

const ROUTE = '/api/gifsy/clients/bajaj/credit-deductions';
const view = (enabled: boolean, lastChange: unknown = null) => ({ slug: 'bajaj', enabled, lastChange });
function json(body: unknown, status = 200) {
  const text = JSON.stringify(body);
  return Promise.resolve({ ok: status >= 200 && status < 300, status, statusText: '', json: () => Promise.resolve(body), text: () => Promise.resolve(text) });
}
type Call = [string, RequestInit | undefined];
const puts = (m: ReturnType<typeof vi.fn>) => (m.mock.calls as Call[]).filter(([, i]) => i?.method === 'PUT');

afterEach(() => { vi.unstubAllGlobals(); });

describe('CreditDeductionsSection', () => {
  it('CDS-1: shows the label, the one-line effect and the current OFF state for THIS client', async () => {
    const fetchMock = vi.fn(() => json({ success: true, data: view(false) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    expect(await screen.findByTestId('credit-deductions-state')).toHaveTextContent('OFF — negative rows are refused');
    expect(screen.getByText(CREDIT_DEDUCTIONS_LABEL)).toBeInTheDocument();
    expect(screen.getByText(/wallets may go below zero and are repaid from future earnings/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: CREDIT_DEDUCTIONS_LABEL })).toHaveAttribute('aria-checked', 'false');
    expect((fetchMock.mock.calls as unknown as Call[])[0][0]).toBe(ROUTE);
  });

  it('CDS-1b: an ON client shows ON and the last change', async () => {
    vi.stubGlobal('fetch', vi.fn(() => json({ success: true, data: view(true, { byName: 'Owner', at: new Date().toISOString(), enabled: true }) })));
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    expect(await screen.findByTestId('credit-deductions-state')).toHaveTextContent('ON — negative points are deducted');
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('credit-deductions-last-change')).toHaveTextContent('Last switched ON by Owner');
  });

  it('CDS-2: ON asks for confirmation naming the client + effect; Cancel sends nothing', async () => {
    const fetchMock = vi.fn(() => json({ success: true, data: view(false) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    fireEvent.click(await screen.findByRole('switch'));
    const dlg = screen.getByTestId('credit-deductions-confirm');
    expect(dlg).toHaveTextContent(/Turn deductions ON for Bajaj\?/);
    expect(dlg).toHaveTextContent(/deducted from outlet wallets/);
    expect(dlg).toHaveTextContent(/below zero/);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('credit-deductions-confirm')).not.toBeInTheDocument();
    expect(puts(fetchMock)).toHaveLength(0);
  });

  it('CDS-3: confirm ON → PUT { enabled: true } → ON + success note', async () => {
    const fetchMock = vi.fn((_u: string, init?: RequestInit) =>
      init?.method === 'PUT'
        ? json({ success: true, data: view(true, { byName: 'Owner', at: new Date().toISOString(), enabled: true }) })
        : json({ success: true, data: view(false) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    fireEvent.click(await screen.findByRole('switch'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, turn ON for Bajaj' })); });
    const p = puts(fetchMock);
    expect(p).toHaveLength(1);
    expect(p[0][0]).toBe(ROUTE);
    expect(JSON.parse(String(p[0][1]?.body))).toEqual({ enabled: true });
    expect(await screen.findByTestId('credit-deductions-done')).toHaveTextContent('Deductions are now ON for Bajaj');
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });

  it('CDS-4: OFF confirms with the OFF effect → PUT { enabled: false }', async () => {
    const fetchMock = vi.fn((_u: string, init?: RequestInit) =>
      json({ success: true, data: view(init?.method === 'PUT' ? false : true) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    fireEvent.click(await screen.findByRole('switch'));
    expect(screen.getByTestId('credit-deductions-confirm')).toHaveTextContent(/Turn deductions OFF for Bajaj\?.*will be refused/);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, turn OFF for Bajaj' })); });
    expect(JSON.parse(String(puts(fetchMock)[0][1]?.body))).toEqual({ enabled: false });
    expect(await screen.findByTestId('credit-deductions-done')).toHaveTextContent('Deductions are now OFF for Bajaj');
  });

  it('CDS-5: an API refusal shows its message + "not changed" and re-reads the real state', async () => {
    const fetchMock = vi.fn((_u: string, init?: RequestInit) =>
      init?.method === 'PUT'
        ? json({ success: false, error: 'Only a Gifsy Admin can view or change the credits-upload deductions switch.' }, 403)
        : json({ success: true, data: view(false) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    fireEvent.click(await screen.findByRole('switch'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, turn ON for Bajaj' })); });
    expect(await screen.findByTestId('credit-deductions-error')).toHaveTextContent(/Only a Gifsy Admin .*The setting was not changed/);
    await waitFor(() => expect((fetchMock.mock.calls as unknown as Call[]).filter(([, i]) => !i?.method || i.method === 'GET').length).toBe(2));
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByTestId('credit-deductions-done')).not.toBeInTheDocument();
  });

  it('CDS-5b: a load failure is loud with Retry (never shown as OFF)', async () => {
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => json({ success: false, error: 'Internal server error' }, 500))
      .mockImplementation(() => json({ success: true, data: view(true) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    expect(await screen.findByTestId('credit-deductions-load-error')).toHaveTextContent(/Could not load the deductions setting: Internal server error/);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(await screen.findByTestId('credit-deductions-state')).toHaveTextContent('ON');
  });

  it('CDS-6: no reply → "may or may not have been saved" + re-read', async () => {
    const fetchMock = vi.fn((_u: string, init?: RequestInit) =>
      init?.method === 'PUT' ? Promise.reject(new TypeError('Failed to fetch')) : json({ success: true, data: view(false) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    fireEvent.click(await screen.findByRole('switch'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, turn ON for Bajaj' })); });
    expect(await screen.findByTestId('credit-deductions-error')).toHaveTextContent(/may or may not have been saved/);
  });
});
