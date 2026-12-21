/// <reference types="vitest/globals" />
/**
 * Gifsy console → client → "Credits upload deductions" (owner decision 2026-12-21; dual-audit fixes same day).
 *   CDS-1 reads THIS client's state and shows label + one-line effect + ON/OFF (+ last change).
 *   CDS-2 ON asks for confirmation naming the client + effect (below zero → can't redeem; undo blocked once new points
 *         arrive); focus moves to Cancel; Escape cancels; focus returns to the switch; nothing sent.
 *   CDS-3 confirm → PUT { enabled: true } → new state + success note; focus back on the switch.
 *   CDS-4 OFF confirmation names how many waiting batches have negative rows (refused at confirm) → PUT { enabled: false }.
 *   CDS-5 a 4xx → the API's message + "not changed", state re-read; a 5xx / lost reply → "may or may not have been saved".
 *   CDS-6 a failed save followed by a failed re-read CLEARS the old state (shown as unknown + Retry), never as current.
 *   CDS-7 read-only (canEdit false, Gifsy staff): switch disabled + "Read-only" note.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import { CreditDeductionsSection, CREDIT_DEDUCTIONS_LABEL } from '../credit-deductions-section';

const ROUTE = '/api/gifsy/clients/bajaj/credit-deductions';
const view = (enabled: boolean, over: Record<string, unknown> = {}) => ({ slug: 'bajaj', enabled, canEdit: true, lastChange: null, pendingNegativeBatches: 0, ...over });
function json(body: unknown, status = 200) {
  const text = JSON.stringify(body);
  return Promise.resolve({ ok: status >= 200 && status < 300, status, statusText: '', json: () => Promise.resolve(body), text: () => Promise.resolve(text) });
}
type Call = [string, RequestInit | undefined];
const calls = (m: ReturnType<typeof vi.fn>) => m.mock.calls as unknown as Call[];
const puts = (m: ReturnType<typeof vi.fn>) => calls(m).filter(([, i]) => i?.method === 'PUT');
const gets = (m: ReturnType<typeof vi.fn>) => calls(m).filter(([, i]) => !i?.method || i.method === 'GET');

afterEach(() => { vi.unstubAllGlobals(); });

describe('CreditDeductionsSection', () => {
  it('CDS-1: label, one-line effect, current OFF state for THIS client', async () => {
    const fetchMock = vi.fn(() => json({ success: true, data: view(false) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    expect(await screen.findByTestId('credit-deductions-state')).toHaveTextContent('OFF — negative rows are refused');
    expect(screen.getByText(CREDIT_DEDUCTIONS_LABEL)).toBeInTheDocument();
    expect(screen.getByText(/wallets may go below zero and are repaid from future earnings/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: CREDIT_DEDUCTIONS_LABEL })).toHaveAttribute('aria-checked', 'false');
    expect(calls(fetchMock)[0][0]).toBe(ROUTE);
  });

  it('CDS-1b: an ON client shows ON and the last change', async () => {
    vi.stubGlobal('fetch', vi.fn(() => json({ success: true, data: view(true, { lastChange: { byName: 'Owner', at: new Date().toISOString(), enabled: true } }) })));
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    expect(await screen.findByTestId('credit-deductions-state')).toHaveTextContent('ON — negative points are deducted');
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('credit-deductions-last-change')).toHaveTextContent('Last switched ON by Owner');
  });

  it('CDS-2: ON confirmation names client + effect; focus on Cancel; Escape cancels and returns focus; nothing sent', async () => {
    const fetchMock = vi.fn(() => json({ success: true, data: view(false) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    const sw = await screen.findByRole('switch');
    fireEvent.click(sw);
    const dlg = screen.getByTestId('credit-deductions-confirm');
    expect(dlg).toHaveTextContent(/Turn deductions ON for Bajaj\?/);
    expect(dlg).toHaveTextContent(/deducted from outlet wallets/);
    expect(dlg).toHaveTextContent(/can't redeem until its balance is back to zero or more/);
    expect(dlg).toHaveTextContent(/undone only until new points arrive on that wallet — after that, undo is blocked/);
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.keyDown(dlg, { key: 'Escape' });
    expect(screen.queryByTestId('credit-deductions-confirm')).not.toBeInTheDocument();
    expect(sw).toHaveFocus();
    expect(puts(fetchMock)).toHaveLength(0);
    fireEvent.click(sw);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(sw).toHaveFocus();
    expect(puts(fetchMock)).toHaveLength(0);
  });

  it('CDS-3: confirm ON → PUT { enabled: true } → ON + success; focus back on the switch', async () => {
    const fetchMock = vi.fn((_u: string, init?: RequestInit) =>
      json({ success: true, data: init?.method === 'PUT' ? view(true, { lastChange: { byName: 'Owner', at: new Date().toISOString(), enabled: true } }) : view(false) }));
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
    await waitFor(() => expect(screen.getByRole('switch')).toHaveFocus());
  });

  it('CDS-4: OFF confirmation says how many waiting batches have negative rows → PUT { enabled: false }', async () => {
    const fetchMock = vi.fn((_u: string, init?: RequestInit) =>
      json({ success: true, data: init?.method === 'PUT' ? view(false) : view(true, { pendingNegativeBatches: 2 }) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    fireEvent.click(await screen.findByRole('switch'));
    expect(screen.getByTestId('credit-deductions-confirm')).toHaveTextContent(/Turn deductions OFF for Bajaj\?.*will be refused/);
    expect(screen.getByTestId('credit-deductions-pending')).toHaveTextContent('2 waiting batches have negative rows and will be refused at confirm.');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, turn OFF for Bajaj' })); });
    expect(JSON.parse(String(puts(fetchMock)[0][1]?.body))).toEqual({ enabled: false });
    expect(await screen.findByTestId('credit-deductions-done')).toHaveTextContent('Deductions are now OFF for Bajaj');
  });

  it('CDS-4b: no waiting batch with negative rows → says so', async () => {
    vi.stubGlobal('fetch', vi.fn(() => json({ success: true, data: view(true, { pendingNegativeBatches: 0 }) })));
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    fireEvent.click(await screen.findByRole('switch'));
    expect(screen.getByTestId('credit-deductions-pending')).toHaveTextContent('No waiting (unconfirmed) batch has negative rows.');
  });

  it('CDS-5: a 4xx shows the API message + "not changed" and re-reads the real state', async () => {
    const fetchMock = vi.fn((_u: string, init?: RequestInit) =>
      init?.method === 'PUT'
        ? json({ success: false, error: 'Only a Gifsy Admin can switch credits-upload deductions on or off.' }, 403)
        : json({ success: true, data: view(false) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    fireEvent.click(await screen.findByRole('switch'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, turn ON for Bajaj' })); });
    expect(await screen.findByTestId('credit-deductions-error')).toHaveTextContent(/Only a Gifsy Admin .*The setting was not changed\.$/);
    await waitFor(() => expect(gets(fetchMock)).toHaveLength(2));
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByTestId('credit-deductions-done')).not.toBeInTheDocument();
  });

  it('CDS-5c: a 409 (a credits confirm is in progress) shows the server message as is, once', async () => {
    const msg = 'Another change to this setting or a credits confirm is in progress — try again in a minute. Nothing was changed.';
    const fetchMock = vi.fn((_u: string, init?: RequestInit) =>
      init?.method === 'PUT' ? json({ success: false, error: msg }, 409) : json({ success: true, data: view(false) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    fireEvent.click(await screen.findByRole('switch'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, turn ON for Bajaj' })); });
    expect(await screen.findByTestId('credit-deductions-error')).toHaveTextContent(new RegExp(`^${msg}$`));
    await waitFor(() => expect(gets(fetchMock)).toHaveLength(2));
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  });

  it.each([
    ['a 5xx', () => json({ success: false, error: 'Internal server error' }, 500)],
    ['a lost reply', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('CDS-5b: %s → "may or may not have been saved" (never "not changed") + re-read', async (_n, putReply) => {
    const fetchMock = vi.fn((_u: string, init?: RequestInit) => (init?.method === 'PUT' ? putReply() : json({ success: true, data: view(false) })));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    fireEvent.click(await screen.findByRole('switch'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, turn ON for Bajaj' })); });
    const err = await screen.findByTestId('credit-deductions-error');
    expect(err).toHaveTextContent(/may or may not have been saved/);
    expect(err).not.toHaveTextContent(/not changed/);
    await waitFor(() => expect(gets(fetchMock)).toHaveLength(2));
  });

  it('CDS-6: failed save + failed re-read → the old state is CLEARED (unknown + Retry), never shown as current', async () => {
    let getCount = 0;
    const fetchMock = vi.fn((_u: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return json({ success: false, error: 'Bad gateway' }, 502);
      getCount += 1;
      return getCount === 1 ? json({ success: true, data: view(false) }) : json({ success: false, error: 'Bad gateway' }, 502);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    fireEvent.click(await screen.findByRole('switch'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes, turn ON for Bajaj' })); });
    expect(await screen.findByTestId('credit-deductions-load-error')).toHaveTextContent(/the current state is unknown/);
    expect(screen.queryByTestId('credit-deductions-state')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.getByTestId('credit-deductions-error')).toHaveTextContent(/may or may not have been saved/);
  });

  it('CDS-6b: a first-load failure is loud with Retry (never shown as OFF)', async () => {
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => json({ success: false, error: 'Internal server error' }, 500))
      .mockImplementation(() => json({ success: true, data: view(true) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    expect(await screen.findByTestId('credit-deductions-load-error')).toHaveTextContent(/Internal server error/);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(await screen.findByTestId('credit-deductions-state')).toHaveTextContent('ON');
  });

  it('CDS-7: read-only (Gifsy staff) — switch disabled, "Read-only" note, clicking does nothing', async () => {
    const fetchMock = vi.fn(() => json({ success: true, data: view(true, { canEdit: false, pendingNegativeBatches: null }) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<CreditDeductionsSection slug="bajaj" clientName="Bajaj" />);
    const sw = await screen.findByRole('switch');
    expect(sw).toBeDisabled();
    expect(screen.getByTestId('credit-deductions-readonly')).toBeInTheDocument();
    fireEvent.click(sw);
    expect(screen.queryByTestId('credit-deductions-confirm')).not.toBeInTheDocument();
    expect(puts(fetchMock)).toHaveLength(0);
  });
});
