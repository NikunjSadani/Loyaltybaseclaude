/// <reference types="vitest/globals" />
/**
 * /scratch/login-history — "Login history" (owner 2026-12-09): HO / Gifsy see one row per person (last sign-in or
 * "Never signed in", sign-ins, active days per month, status incl. Removed), filter (role, search, never signed in,
 * not active 30 days — each sent to the server), sort, page, download the Excel of the same filters; empty states;
 * a vacant-positions note; MIS / SALES get a plain note and no API call.
 * Run: npx vitest run src/app/scratch/login-history
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Page from '../page';
import { ScratchMeContext, type ScratchMe } from '@/lib/scratch/me';
import type { LoginHistoryPage, LoginHistoryRow } from '@/lib/scratch/login-history';

const downloadSpy = vi.fn();
vi.mock('@/lib/download', () => ({ downloadBlob: (...a: unknown[]) => downloadSpy(...a) }));

const meOf = (over: Partial<ScratchMe> = {}): ScratchMe =>
  ({
    role: 'CLIENT_ADMIN', kind: 'HO', readOnly: false, seesAmounts: true, canExport: true, sales: null, campaigns: [],
    nav: { dashboard: true, allocate: true, redeem: false, transactions: true, setup: false, unclaimed: true, reports: true, approvals: true, cardHistory: true },
    ...over,
  }) as ScratchMe;

const row = (over: Partial<LoginHistoryRow> = {}): LoginHistoryRow => ({
  userId: 'u1', name: 'Asha', employeeId: 'E101', roleKey: 'LEVEL:ISR', roleLabel: 'ISR', mobileMasked: '••••3210', status: 'ACTIVE', statusLabel: 'Active',
  lastSignInAt: '2026-12-08T09:30:00.000Z', signIns: 12, neverSignedIn: false, activeDays: [5, 18, 0, 0, 0, 0], activeLast30: 9, ...over,
});
const MONTHS = ['Dec 2026', 'Nov 2026', 'Oct 2026', 'Sep 2026', 'Aug 2026', 'Jul 2026'].map((label, i) => ({ ym: `x${i}`, label }));
const pageOf = (rows: LoginHistoryRow[], over: Partial<LoginHistoryPage> = {}): LoginHistoryPage => ({
  months: MONTHS, rows, total: rows.length, totalPeople: rows.length, page: 1, pageSize: 50,
  roles: [{ key: 'ROLE:CLIENT_ADMIN', label: 'Head office' }, { key: 'LEVEL:ISR', label: 'ISR' }],
  counts: { neverSignedIn: 1, notActive30: 2 }, hiddenVacant: 0, hiddenLeftCount: 0, hiddenLeftMatchingCount: 0, notActiveDays: 30, explanation: '',
  trackingNote: 'Active days are counted from 30 Jun 2026, when tracking started.', trackingStartedOn: '2026-06-30', generatedAt: '2026-12-09T06:00:00.000Z', ...over,
});

const json = (data: unknown, ok = true, status = 200) => ({ ok, status, headers: { get: () => 'application/json' }, json: async () => (ok ? { success: true, data } : { success: false, error: data }) });
let fetchMock: ReturnType<typeof vi.fn>;
const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));

const mount = (me: ScratchMe = meOf()) =>
  render(
    <ScratchMeContext.Provider value={{ status: 'ready', me, retry: () => undefined } as never}>
      <Page />
    </ScratchMeContext.Provider>,
  );

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  downloadSpy.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe('/scratch/login-history', () => {
  it.each([
    ['MIS', 'MIS_USER'],
    ['SALES', 'SALES_ASM'],
  ])('%s: a plain note, no API call', async (kind, role) => {
    mount(meOf({ kind: kind as ScratchMe['kind'], role }));
    expect(await screen.findByText(/Login history is for head office and Gifsy/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('HO: title, explanation, one row per person — last sign-in (IST) or "Never signed in", sign-ins, months, Removed status', async () => {
    fetchMock.mockResolvedValue(
      json(
        pageOf([
          row(),
          row({ userId: 'u2', name: 'Bala', employeeId: null, roleLabel: 'Head office', lastSignInAt: null, signIns: 0, neverSignedIn: true, activeDays: [0, 0, 0, 0, 0, 0], mobileMasked: '—' }),
          row({ userId: 'u3', name: 'Chitra', status: 'REMOVED', statusLabel: 'Removed' }),
        ]),
      ),
    );
    mount();
    expect(screen.getByRole('heading', { name: 'Login history' })).toBeInTheDocument();
    expect(screen.getByText(/staying signed in is not a new sign-in/)).toBeInTheDocument();
    expect(screen.getByText(/An active day is a day the person used the app/)).toBeInTheDocument();
    expect(screen.getByTestId('tracking-note')).toHaveTextContent('Active days are counted from 30 Jun 2026, when tracking started.');
    const r1 = await screen.findByTestId('login-row-u1');
    expect(r1).toHaveTextContent('Asha');
    expect(r1).toHaveTextContent('E101');
    expect(r1).toHaveTextContent('ISR');
    expect(r1).toHaveTextContent('ending 3210');
    expect(r1).toHaveTextContent('8 Dec 2026, 3:00 pm'); // 09:30 UTC = 15:00 IST
    expect(r1).toHaveTextContent('12');
    expect(r1).toHaveTextContent('18');
    const r2 = screen.getByTestId('login-row-u2');
    expect(r2).toHaveTextContent('Never signed in');
    expect(r2).toHaveTextContent('—');
    expect(screen.getByTestId('login-row-u3')).toHaveTextContent('Removed');
    const table = screen.getByRole('table', { name: 'Login history' });
    expect(within(table).getByRole('columnheader', { name: /Dec 2026 this month/ })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: /Nov 2026 last month/ })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: /Jul 2026/ })).toBeInTheDocument();
    expect(screen.getByText('Never signed in (1)')).toBeInTheDocument();
    expect(screen.getByText('Not active in the last 30 days (2)')).toBeInTheDocument();
    expect(urls()[0]).toBe('/api/scratch/login-history?sort=name&dir=asc&page=1&pageSize=50');
  });

  it('filters go to the server and restart at page 1: never signed in, not active, role, search (debounced)', async () => {
    fetchMock.mockResolvedValue(json(pageOf([row()])));
    mount();
    await screen.findByTestId('login-row-u1');
    fireEvent.click(screen.getByRole('checkbox', { name: /Never signed in/ }));
    await waitFor(() => expect(urls().at(-1)).toContain('neverSignedIn=true'));
    fireEvent.click(screen.getByRole('checkbox', { name: /Not active in the last 30 days/ }));
    await waitFor(() => expect(urls().at(-1)).toContain('notActive30=true'));
    fireEvent.change(screen.getByRole('combobox', { name: 'Role / level' }), { target: { value: 'LEVEL:ISR' } });
    await waitFor(() => expect(urls().at(-1)).toContain('role=LEVEL%3AISR'));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: '3210' } });
    await waitFor(() => expect(urls().at(-1)).toContain('q=3210'));
    expect(urls().at(-1)).toContain('page=1');
  });

  it('"Hide removed / left people" is on by default; turning it off asks for them (showLeft=true)', async () => {
    fetchMock.mockResolvedValue(json(pageOf([row()])));
    mount();
    await screen.findByTestId('login-row-u1');
    const box = screen.getByRole('checkbox', { name: 'Hide removed / left people (0)' });
    expect(box).toBeChecked();
    expect(urls()[0]).not.toContain('showLeft');
    fireEvent.click(box);
    await waitFor(() => expect(urls().at(-1)).toContain('showLeft=true'));
  });

  it('on page 2, changing a filter goes back to page 1', async () => {
    fetchMock.mockResolvedValue(json(pageOf([row()], { total: 120, totalPeople: 120 })));
    mount();
    await screen.findByTestId('login-row-u1');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(urls().at(-1)).toContain('page=2'));
    fetchMock.mockResolvedValue(json(pageOf([row()], { total: 120, totalPeople: 120, page: 2 })));
    await waitFor(() => expect(screen.getByText('51–100 of 120')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('checkbox', { name: /Never signed in/ }));
    await waitFor(() => expect(urls().at(-1)).toContain('neverSignedIn=true'));
    expect(urls().at(-1)).toContain('page=1');
    expect(urls().at(-1)).not.toContain('page=2');
  });

  it('Download Excel uses the search text as typed — even before the debounced list reload', async () => {
    fetchMock.mockResolvedValue(json(pageOf([row()])));
    mount();
    await screen.findByTestId('login-row-u1');
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h === 'content-type' ? 'application/octet-stream' : 'attachment; filename="f.xlsx"') },
      blob: async () => new Blob(['x']),
    });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'Asha' } });
    fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
    await waitFor(() => expect(downloadSpy).toHaveBeenCalled());
    expect(urls().find((u) => u.includes('export.xlsx'))).toContain('q=Asha');
  });

  it('sorting a column asks the server (numbers newest / biggest first; again flips it) and marks aria-sort', async () => {
    fetchMock.mockResolvedValue(json(pageOf([row()])));
    mount();
    await screen.findByTestId('login-row-u1');
    fireEvent.click(screen.getByRole('button', { name: 'Last sign-in' }));
    await waitFor(() => expect(urls().at(-1)).toContain('sort=lastSignIn&dir=desc'));
    expect(screen.getByRole('columnheader', { name: 'Last sign-in' })).toHaveAttribute('aria-sort', 'descending');
    fireEvent.click(screen.getByRole('button', { name: 'Last sign-in' }));
    await waitFor(() => expect(urls().at(-1)).toContain('sort=lastSignIn&dir=asc'));
  });

  it('paging: shows the range and asks for the next page', async () => {
    fetchMock.mockResolvedValue(json(pageOf([row()], { total: 120, totalPeople: 120 })));
    mount();
    await screen.findByTestId('login-row-u1');
    expect(screen.getByText('1–50 of 120')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(urls().at(-1)).toContain('page=2'));
  });

  it('empty states: no people at all vs nobody matching the filters (with Clear filters)', async () => {
    fetchMock.mockResolvedValueOnce(json(pageOf([], { totalPeople: 0 })));
    const { unmount } = mount();
    expect(await screen.findByText(/This brand has no head office, MIS, sales or zonal users yet/)).toBeInTheDocument();
    unmount();
    fetchMock.mockResolvedValue(json(pageOf([], { totalPeople: 40, total: 0 })));
    mount();
    expect(await screen.findByText(/No one matches these filters/)).toBeInTheDocument();
  });

  it('default load with hidden people: "N of M people match" (M net of hidden) and the hide checkbox shows how many', async () => {
    fetchMock.mockResolvedValue(json(pageOf([row()], { total: 40, totalPeople: 45, hiddenLeftCount: 5 })));
    mount();
    await screen.findByTestId('login-row-u1');
    expect(screen.getByText('40 of 45 people match')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Hide removed / left people (5)' })).toBeChecked();
  });

  it('when the hide alone empties the list: says so and "Show them" un-hides (never "no users yet")', async () => {
    fetchMock.mockResolvedValue(json(pageOf([], { total: 0, totalPeople: 0, hiddenLeftCount: 3, hiddenLeftMatchingCount: 3 })));
    mount();
    expect(await screen.findByText(/Everyone matching is a removed or left person — untick ‘Hide removed \/ left people’ to see them/)).toBeInTheDocument();
    expect(screen.queryByText(/This brand has no head office/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show them' }));
    await waitFor(() => expect(urls().at(-1)).toContain('showLeft=true'));
    expect(screen.getByRole('checkbox', { name: /Hide removed \/ left people/ })).not.toBeChecked();
  });

  it('hidden people who would NOT pass the checkboxes: only "No one matches", no Show them (two-Ravi case)', async () => {
    fetchMock.mockResolvedValue(json(pageOf([], { total: 0, totalPeople: 10, hiddenLeftCount: 1, hiddenLeftMatchingCount: 0 })));
    mount();
    expect(await screen.findByText(/No one matches these filters/)).toBeInTheDocument();
    expect(screen.queryByText(/Everyone matching is a removed or left person/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show them' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Include removed/ })).not.toBeInTheDocument();
  });

  it('sort header buttons are ≥ 44px tap targets on phones (min-h-11), compact from sm up', async () => {
    fetchMock.mockResolvedValue(json(pageOf([row()])));
    mount();
    await screen.findByTestId('login-row-u1');
    for (const name of ['Name', 'Last sign-in', 'Sign-ins']) {
      const b = screen.getByRole('button', { name });
      expect(b.className).toContain('min-h-11');
      expect(b.className).toContain('sm:min-h-0');
    }
  });

  it('role choices are the server’s (built from the visible set)', async () => {
    fetchMock.mockResolvedValue(json(pageOf([row()], { roles: [{ key: 'LEVEL:ISR', label: 'ISR' }] })));
    mount();
    await screen.findByTestId('login-row-u1');
    const opts = Array.from((screen.getByRole('combobox', { name: 'Role / level' }) as HTMLSelectElement).options).map((o) => o.textContent);
    expect(opts).toEqual(['Everyone', 'ISR']);
  });

  it('says how many vacant positions are not listed (never silent)', async () => {
    fetchMock.mockResolvedValue(json(pageOf([row()], { hiddenVacant: 3 })));
    mount();
    expect(await screen.findByText(/3 empty position records in the employee hierarchy .* are not listed/)).toBeInTheDocument();
  });

  it('a failed load is a loud error with Retry', async () => {
    fetchMock.mockResolvedValue(json('Login history is for head office and Gifsy only.', false, 403));
    mount();
    expect(await screen.findByRole('alert')).toHaveTextContent('Login history is for head office and Gifsy only.');
  });

  it('Download Excel uses the same filters and saves the file; a refusal is shown, not saved', async () => {
    fetchMock.mockResolvedValue(json(pageOf([row()])));
    mount();
    await screen.findByTestId('login-row-u1');
    fireEvent.click(screen.getByRole('checkbox', { name: /Never signed in/ }));
    await waitFor(() => expect(urls().at(-1)).toContain('neverSignedIn=true'));
    const blob = new Blob(['x']);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h === 'content-type' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'attachment; filename="scratch-login-history-2026-12-09.xlsx"') },
      blob: async () => blob,
    });
    fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
    await waitFor(() => expect(downloadSpy).toHaveBeenCalledWith(blob, 'scratch-login-history-2026-12-09.xlsx'));
    expect(urls().find((u) => u.includes('export.xlsx'))).toBe('/api/scratch/login-history/export.xlsx?neverSignedIn=true&sort=name&dir=asc');

    fetchMock.mockResolvedValueOnce(json('Scratch cards are not switched on for this brand.', false, 404));
    fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
    expect(await screen.findByText(/The Excel could not be made: Scratch cards are not switched on/)).toBeInTheDocument();
    expect(downloadSpy).toHaveBeenCalledTimes(1);
  });
});

// ── ZTMSE phase 1 (owner 2026-12-10): zonal admins are listed under the client's own label ──────────────────────────
describe('login history page — zonal admins (ZTMSE)', () => {
  it('shows the ZTMSE option (server order: after the ladder) and its rows; picking it filters on the server', async () => {
    const z = row({ userId: 'z1', name: 'Tara', employeeId: 'ZT-1', roleKey: 'LEVEL:ZONAL', roleLabel: 'ZTMSE' });
    fetchMock.mockResolvedValue(
      json(pageOf([row(), z], { roles: [{ key: 'ROLE:CLIENT_ADMIN', label: 'Head office' }, { key: 'LEVEL:NSM', label: 'NSM' }, { key: 'LEVEL:ISR', label: 'ISR' }, { key: 'LEVEL:ZONAL', label: 'ZTMSE' }] })),
    );
    mount();
    const r = await screen.findByTestId('login-row-z1');
    expect(r).toHaveTextContent('Tara');
    expect(r).toHaveTextContent('ZT-1');
    expect(r).toHaveTextContent('ZTMSE');
    const select = screen.getByRole('combobox', { name: 'Role / level' }) as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['Everyone', 'Head office', 'NSM', 'ISR', 'ZTMSE']);
    fireEvent.change(select, { target: { value: 'LEVEL:ZONAL' } });
    await waitFor(() => expect(urls().at(-1)).toContain('role=LEVEL%3AZONAL'));
  });
});
