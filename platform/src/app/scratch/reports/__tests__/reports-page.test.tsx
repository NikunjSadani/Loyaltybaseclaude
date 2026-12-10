/// <reference types="vitest/globals" />
/**
 * /scratch/reports (1b B3): the history Excel is fetched from the SERVER with the chosen filters and saved under the
 * server's file name; SALES without the download right (not ZNM / NSM) get a plain pointer to their on-screen lists
 * and no button; a refused / failed download is shown loudly and nothing is saved.
 * Run: npx vitest run src/app/scratch/reports/__tests__/reports-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => <a href={href} {...p}>{children}</a>,
}));
const downloads: { blob: Blob; name: string }[] = [];
vi.mock('@/lib/download', () => ({ downloadBlob: (blob: Blob, name: string) => downloads.push({ blob, name }) }));

import Page from '../page';
import { ScratchMeContext, type ScratchMe } from '@/lib/scratch/me';

const campaign = { id: 'camp1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE' as const, live: true, closedReason: null, clubs: [{ id: 'club1', name: 'Gold', sortOrder: 1 }] };
const meOf = (over: Partial<ScratchMe>): ScratchMe => ({
  role: 'SALES_STATE_HEAD', kind: 'SALES', readOnly: false, seesAmounts: false, canExport: true, sales: null, campaigns: [campaign],
  nav: { dashboard: true, allocate: true, redeem: true, transactions: true, setup: false, unclaimed: true, reports: true, approvals: false, cardHistory: true },
  ...over,
});
const page = (me: ScratchMe) => (
  <ScratchMeContext.Provider value={{ status: 'ready', me, retry: () => {} }}>
    <Page />
  </ScratchMeContext.Provider>
);

let fetchMock: ReturnType<typeof vi.fn>;
let reply: 'file' | 'cap' | 'offline';
beforeEach(() => {
  downloads.length = 0;
  reply = 'file';
  try { localStorage.clear(); } catch { /* ignore */ }
  fetchMock = vi.fn(async () => {
    if (reply === 'offline') throw new TypeError('Failed to fetch');
    if (reply === 'cap') {
      return {
        ok: false, status: 422, headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ success: false, error: '1,20,000 cards match — the history download is limited to 1,00,000 cards per file. Nothing was downloaded.' }),
      };
    }
    return {
      ok: true, status: 200,
      headers: new Headers({ 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': 'attachment; filename="scratch-history-DIW-2026-12-02.xlsx"' }),
      blob: async () => new Blob(['PK'], { type: 'application/octet-stream' }),
    };
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('/scratch/reports', () => {
  it('ZNM: downloads the server file with the filters; masked-amount note shown', async () => {
    render(page(meOf({})));
    expect(screen.getByText(/Cards the outlet has not scratched yet show “Hidden until scratched”/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Whose'), { target: { value: 'mine' } });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } });
    fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0].name).toBe('scratch-history-DIW-2026-12-02.xlsx');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/campaigns/camp1/reports/redemption-history.xlsx?scope=mine&from=2026-11-01');
    expect(screen.getByRole('status')).toHaveTextContent('Saved scratch-history-DIW-2026-12-02.xlsx.');
  });

  it('a rep (no download right): no button, a plain pointer to Transactions and Unclaimed', () => {
    render(page(meOf({ role: 'SALES_SO', canExport: false })));
    expect(screen.queryByRole('button', { name: /Download Excel/ })).not.toBeInTheDocument();
    const box = screen.getByTestId('reports-no-download');
    expect(box).toHaveTextContent('Excel downloads are for Zonal and National heads, head office, Gifsy and MIS.');
    expect(screen.getByRole('link', { name: 'Transactions' })).toHaveAttribute('href', '/scratch/transactions');
    expect(screen.getByRole('link', { name: 'Unclaimed' })).toHaveAttribute('href', '/scratch/unclaimed');
  });

  it('HO: over the cap → the server message, loudly; nothing saved', async () => {
    reply = 'cap';
    render(page(meOf({ role: 'CLIENT_ADMIN', kind: 'HO', seesAmounts: true })));
    expect(screen.queryByLabelText('Whose')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The history download failed: 1,20,000 cards match');
    expect(downloads).toHaveLength(0);
  });

  it('offline → a plain connection message', async () => {
    reply = 'offline';
    render(page(meOf({ role: 'MIS_USER', kind: 'MIS', readOnly: true, seesAmounts: true })));
    fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't reach the server");
  });
});
