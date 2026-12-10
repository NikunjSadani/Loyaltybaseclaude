/// <reference types="vitest/globals" />
/**
 * /scratch/approvers — "Approver access" (owner 2026-12-07 — "MIS user + approve right"): head office / Gifsy see the
 * brand's MIS users with a "Can approve scratch cards" switch; every change is confirmed; the server's message is shown;
 * a refusal is loud (focused) and re-reads the real state while the old list stays on screen; non-active users can't be
 * turned on (and the switch says why); an automatic turn-off says why; a cut list says so; MIS / SALES get a plain
 * note and no API call.
 * Run: npx vitest run src/app/scratch/approvers
 */
import React from 'react';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Page from '../page';
import { ScratchMeContext, type ScratchMe } from '@/lib/scratch/me';
import type { ScratchApprover } from '@/lib/scratch/approvers';

const meOf = (over: Partial<ScratchMe> = {}): ScratchMe =>
  ({
    role: 'CLIENT_ADMIN', kind: 'HO', readOnly: false, seesAmounts: true, canExport: true, sales: null, campaigns: [],
    nav: { dashboard: true, allocate: true, redeem: false, transactions: true, setup: false, unclaimed: true, reports: true, approvals: true, cardHistory: true },
    ...over,
  }) as ScratchMe;

const user = (over: Partial<ScratchApprover> = {}): ScratchApprover => ({
  userId: 'u1', name: 'Meera', mobileMasked: '••••3210', active: true, status: 'ACTIVE', canApprove: false, grantedAt: null, grantedBy: null, autoRevokedNote: null, ...over,
});
const listOf = (users: ScratchApprover[], extra: { total?: number; truncated?: boolean } = {}) => ({ users, total: extra.total ?? users.length, truncated: extra.truncated ?? false });

const json = (data: unknown, ok = true, status = 200) => ({ ok, status, json: async () => (ok ? { success: true, data } : { success: false, error: data }) });
let fetchMock: ReturnType<typeof vi.fn>;

const mount = (me: ScratchMe) =>
  render(
    <ScratchMeContext.Provider value={{ status: 'ready', me, retry: () => undefined } as never}>
      <Page />
    </ScratchMeContext.Provider>,
  );

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('/scratch/approvers (Approver access)', () => {
  it.each([
    ['MIS', 'MIS_USER'],
    ['SALES', 'SALES_ASM'],
  ])('%s: a plain note, no API call', async (kind, role) => {
    mount(meOf({ kind: kind as ScratchMe['kind'], role }));
    expect(await screen.findByText(/Head office chooses who may approve scratch cards/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('HO: title, MIS users (masked mobile read as "ending …", switch state, not-active + why), Gifsy creates MIS users', async () => {
    fetchMock.mockResolvedValueOnce(
      json(
        listOf([
          user({ canApprove: true, grantedAt: '2026-12-07T05:00:00.000Z', grantedBy: 'Head' }),
          user({ userId: 'u2', name: 'Old MIS', mobileMasked: '••••1111', active: false, status: 'INACTIVE', autoRevokedNote: 'Turned off automatically: user was deactivated' }),
        ]),
      ),
    );
    mount(meOf());
    expect(await screen.findByRole('heading', { name: 'Approver access' })).toBeInTheDocument();
    const row1 = await screen.findByTestId('approver-u1');
    expect(fetchMock).toHaveBeenCalledWith('/api/scratch/approvers');
    expect(row1).toHaveTextContent('ending 3210');
    expect(row1).toHaveTextContent(/allowed to approve since .* by Head/);
    expect(within(row1).getByRole('switch', { name: 'Can approve scratch cards: Meera' })).toBeChecked();
    const row2 = screen.getByTestId('approver-u2');
    expect(row2).toHaveTextContent('Not active');
    expect(row2).toHaveTextContent('Turned off automatically: user was deactivated');
    const sw2 = within(row2).getByRole('switch');
    expect(sw2).toBeDisabled();
    expect(sw2).toHaveAccessibleDescription(/Only active users can be allowed to approve/);
    expect(screen.getByText(/MIS users are created by Gifsy in User Accounts\. Ask your Gifsy account manager/)).toBeInTheDocument();
  });

  it('Gifsy gets its own wording (it adds MIS users itself)', async () => {
    fetchMock.mockResolvedValueOnce(json(listOf([user()])));
    mount(meOf({ kind: 'GIFSY', role: 'GIFSY_ADMIN' }));
    expect(await screen.findByText(/Choose which of this brand’s MIS users may approve/)).toBeInTheDocument();
    expect(screen.getByText(/Add one there for this brand/)).toBeInTheDocument();
  });

  it('a list cut at the cap says so, with the total', async () => {
    fetchMock.mockResolvedValueOnce(json(listOf([user()], { total: 1500, truncated: true })));
    mount(meOf());
    expect(await screen.findByText('Showing the first 1 of 1,500 MIS users (by name).')).toBeInTheDocument();
  });

  it('turning it on: confirm dialog → ONE PUT {canApprove:true} → server message + the switch is on', async () => {
    fetchMock.mockResolvedValueOnce(json(listOf([user()])));
    mount(meOf());
    fireEvent.click(await screen.findByRole('switch', { name: 'Can approve scratch cards: Meera' }));
    expect(await screen.findByText('Allow Meera to approve scratch cards?')).toBeInTheDocument();
    let resolve!: (v: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const btn = screen.getByRole('button', { name: 'Allow to approve' });
    fireEvent.click(btn);
    fireEvent.click(btn);
    resolve(json({ user: user({ canApprove: true, grantedAt: '2026-12-07T05:00:00.000Z', grantedBy: 'Head' }), changed: true, message: 'Meera can now approve scratch cards.' }));
    expect(await screen.findByText('Meera can now approve scratch cards.')).toBeInTheDocument();
    const puts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(puts[0][0]).toBe('/api/scratch/approvers/u1');
    expect(JSON.parse(String((puts[0][1] as RequestInit).body))).toEqual({ canApprove: true });
    expect(screen.getByRole('switch', { name: 'Can approve scratch cards: Meera' })).toBeChecked();
  });

  it('turning it off says decisions already made stay; a cancel changes nothing', async () => {
    fetchMock.mockResolvedValueOnce(json(listOf([user({ canApprove: true })])));
    mount(meOf({ kind: 'GIFSY', role: 'GIFSY_ADMIN' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Can approve scratch cards: Meera' }));
    expect(await screen.findByText(/Decisions they already made stay as they are/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Stop Meera approving scratch cards?')).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(1); // only the list
  });

  it('a refusal is loud + focused ("Nothing was changed" + the reason); the list is re-read and stays on screen meanwhile', async () => {
    fetchMock.mockResolvedValueOnce(json(listOf([user()])));
    mount(meOf());
    fireEvent.click(await screen.findByRole('switch', { name: 'Can approve scratch cards: Meera' }));
    fetchMock.mockResolvedValueOnce(json('Meera is not active — ask Gifsy to reactivate them in User Accounts first.', false, 400));
    let resolveList!: (v: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => (resolveList = r)));
    fireEvent.click(await screen.findByRole('button', { name: 'Allow to approve' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Nothing was changed for Meera: Meera is not active');
    await waitFor(() => expect(alert).toHaveFocus());
    // while the re-read runs, the old list is still there
    expect(screen.getByTestId('approver-u1')).toBeInTheDocument();
    resolveList(json(listOf([user({ active: false, status: 'INACTIVE' })])));
    expect(await screen.findByText('Not active')).toBeInTheDocument();
  });

  it('the list failing shows the reason with Retry', async () => {
    fetchMock.mockResolvedValueOnce(json('Bad Gateway', false, 502));
    mount(meOf());
    expect(await screen.findByRole('alert')).toHaveTextContent('Bad Gateway');
    fetchMock.mockResolvedValueOnce(json(listOf([user()])));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('approver-u1')).toBeInTheDocument();
  });

  it('no MIS users yet: a plain note', async () => {
    fetchMock.mockResolvedValueOnce(json(listOf([])));
    mount(meOf());
    expect(await screen.findByText(/This brand has no MIS users yet/)).toBeInTheDocument();
  });
});
