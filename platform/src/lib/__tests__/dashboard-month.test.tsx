/// <reference types="vitest/globals" />
/**
 * Shared dashboard month (useDashboardMonth + helpers, src/lib/dashboard-month.ts).
 *  - DM1: default = the current IST month; nothing in URL / storage → no /api/auth/me call
 *  - DM2: `?month=` in the URL wins over the stored value (and is then stored)
 *  - DM3: storage restore, keyed per tenant + user (/api/auth/me); another tenant / user never inherits it;
 *         the restored month is written into ?month=
 *  - DM4: an invalid / future URL month → droppedMonth + current month (and the URL is corrected); the picker says so
 *  - DM5: an invalid stored month → droppedMonth, the current month stays
 *  - DM6: setMonth writes the URL + storage; ignores invalid values
 *  - DM7: withMonthParam / isValidDashboardMonth / dashboardMonthLabel / effectiveDashboardMonth
 *  - DM8: dashboardMonthOptions — All time first, 26 entries, newest first, no future month
 * Dates are computed relative to `new Date()` (never hardcoded months).
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';
import {
  ALL_TIME, useDashboardMonth, withMonthParam, isValidDashboardMonth, dashboardMonthLabel,
  effectiveDashboardMonth, dashboardMonthOptions, dashboardMonthStorageKey, type DashboardMonthState,
} from '@/lib/dashboard-month';
import { dashboardProgramStorageKey } from '@/lib/dashboard-program';
import { currentIstMonth, monthLabel, monthOptions } from '@/lib/visibility-report';
import { MonthPicker } from '@/components/admin/dashboard/MonthPicker';

const CUR = currentIstMonth();
const PREV = monthOptions(3)[1].value;
const OLDER = monthOptions(3)[2].value;
function nextMonth(m: string): string {
  const y = Number(m.slice(0, 4));
  const mo = Number(m.slice(5, 7));
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
}
const FUTURE = nextMonth(CUR);

const KEY = dashboardMonthStorageKey(dashboardProgramStorageKey('bajaj', 'u1'));

function mockSession(me: { clientId?: string; id?: string } | 'fail' = { clientId: 'bajaj', id: 'u1' }) {
  const fn = vi.fn(async (url: string) => {
    if (String(url).startsWith('/api/auth/me')) {
      if (me === 'fail') return { ok: false, status: 401, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ success: true, data: me }) };
    }
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

beforeEach(() => { mockSession(); });

afterEach(() => {
  vi.unstubAllGlobals();
  try { window.sessionStorage.clear(); } catch { /* ignore */ }
  window.history.replaceState(null, '', '/');
});

let latest: DashboardMonthState | null = null;

function Harness() {
  const m = useDashboardMonth();
  latest = m;
  return (
    <div>
      <span data-testid="ready">{m.ready ? 'yes' : 'no'}</span>
      <span data-testid="value">[{m.month}]</span>
      <MonthPicker
        id="mp"
        testId="mp"
        value={m.month}
        onChange={m.setMonth}
        droppedMonth={m.droppedMonth}
        onDismissDropped={m.dismissDropped}
      />
    </div>
  );
}

const searchMonth = () => new URLSearchParams(window.location.search).get('month');

describe('useDashboardMonth', () => {
  it('DM1: default = current IST month, ready at once, no session lookup when nothing is stored', async () => {
    const fn = mockSession();
    render(<Harness />);
    expect(screen.getByTestId('ready')).toHaveTextContent('yes');
    expect(screen.getByTestId('value')).toHaveTextContent(`[${CUR}]`);
    expect((screen.getByTestId('mp') as HTMLSelectElement).value).toBe(CUR);
    await new Promise((r) => setTimeout(r, 20));
    expect(fn).not.toHaveBeenCalled();
    expect(window.location.search).toBe(''); // the default never rewrites the URL
    expect(screen.queryByTestId('month-picker-dropped')).not.toBeInTheDocument();
  });

  it('DM2: ?month= in the URL wins over the stored value, and is then stored', async () => {
    window.sessionStorage.setItem(KEY, PREV);
    window.history.replaceState(null, '', '/admin/dashboard?month=all');
    render(<Harness />);
    expect(screen.getByTestId('value')).toHaveTextContent('[all]');
    await waitFor(() => expect(window.sessionStorage.getItem(KEY)).toBe(ALL_TIME));
    expect(screen.getByTestId('value')).toHaveTextContent('[all]');
  });

  it('DM2b: a URL month is case/space tolerant ("ALL" → all)', async () => {
    window.history.replaceState(null, '', '/admin/dashboard?month=ALL');
    render(<Harness />);
    expect(screen.getByTestId('value')).toHaveTextContent('[all]');
  });

  it('DM3: a month stored by another dashboard is restored once the session resolves, and written into ?month=', async () => {
    window.sessionStorage.setItem(KEY, PREV);
    window.history.replaceState(null, '', '/admin/dashboards/kyc');
    render(<Harness />);
    expect(screen.getByTestId('value')).toHaveTextContent(`[${CUR}]`); // until the session is known
    await waitFor(() => expect(screen.getByTestId('value')).toHaveTextContent(`[${PREV}]`));
    await waitFor(() => expect(searchMonth()).toBe(PREV));
  });

  it('DM3b: storage is keyed per tenant AND user — another tenant / user never inherits the month', async () => {
    const otherTenant = dashboardMonthStorageKey(dashboardProgramStorageKey('deoleo', 'u1'));
    const otherUser = dashboardMonthStorageKey(dashboardProgramStorageKey('bajaj', 'u2'));
    expect(KEY).toBe('gifsy.adminDashboards.month:bajaj:u1');
    expect(otherTenant).not.toBe(KEY);
    expect(otherUser).not.toBe(KEY);
    window.sessionStorage.setItem(otherTenant, PREV);
    window.sessionStorage.setItem(otherUser, OLDER);
    const fn = mockSession();
    render(<Harness />);
    await waitFor(() => expect(fn).toHaveBeenCalled()); // something is stored → the session is looked up
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('value')).toHaveTextContent(`[${CUR}]`);
    fireEvent.change(screen.getByTestId('mp'), { target: { value: ALL_TIME } });
    await waitFor(() => expect(window.sessionStorage.getItem(KEY)).toBe(ALL_TIME));
    expect(window.sessionStorage.getItem(otherTenant)).toBe(PREV); // untouched
    expect(window.sessionStorage.getItem(otherUser)).toBe(OLDER);
  });

  it('DM3c: session unknown (/auth/me fails) → nothing restored and nothing stored; the URL still carries it', async () => {
    mockSession('fail');
    window.sessionStorage.setItem(KEY, PREV);
    render(<Harness />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('value')).toHaveTextContent(`[${CUR}]`);
    fireEvent.change(screen.getByTestId('mp'), { target: { value: OLDER } });
    await waitFor(() => expect(screen.getByTestId('value')).toHaveTextContent(`[${OLDER}]`));
    await new Promise((r) => setTimeout(r, 20));
    expect(window.sessionStorage.getItem(KEY)).toBe(PREV);
    expect(searchMonth()).toBe(OLDER);
  });

  it.each([
    ['garbage', 'garbage'],
    ['a future month', FUTURE],
    ['month 13', `${CUR.slice(0, 4)}-13`],
  ])('DM4: %s in the URL → current month + droppedMonth, said out loud, URL corrected', async (_label, bad) => {
    window.history.replaceState(null, '', `/admin/dashboard?month=${encodeURIComponent(bad)}`);
    render(<Harness />);
    expect(screen.getByTestId('value')).toHaveTextContent(`[${CUR}]`);
    expect(latest!.droppedMonth).toBe(bad.toLowerCase());
    expect(await screen.findByTestId('month-picker-dropped')).toHaveTextContent(
      `Month “${bad.toLowerCase()}” can't be shown (not a valid month, or in the future) — showing ${monthLabel(CUR)}.`,
    );
    expect(searchMonth()).toBe(CUR);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss month notice' }));
    expect(screen.queryByTestId('month-picker-dropped')).not.toBeInTheDocument();
  });

  it('DM5: an invalid stored month is not applied silently — droppedMonth, current month stays', async () => {
    window.sessionStorage.setItem(KEY, FUTURE);
    render(<Harness />);
    await waitFor(() => expect(latest!.droppedMonth).toBe(FUTURE));
    expect(screen.getByTestId('value')).toHaveTextContent(`[${CUR}]`);
    expect(await screen.findByTestId('month-picker-dropped')).toBeInTheDocument();
  });

  it('DM6: setMonth writes ?month= and storage; clears a dropped notice; invalid values are ignored', async () => {
    window.history.replaceState(null, '', '/admin/dashboard?month=nope');
    render(<Harness />);
    expect(await screen.findByTestId('month-picker-dropped')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('mp'), { target: { value: PREV } });
    expect(screen.getByTestId('value')).toHaveTextContent(`[${PREV}]`);
    expect(searchMonth()).toBe(PREV);
    expect(screen.queryByTestId('month-picker-dropped')).not.toBeInTheDocument();
    await waitFor(() => expect(window.sessionStorage.getItem(KEY)).toBe(PREV));
    act(() => latest!.setMonth(FUTURE));
    act(() => latest!.setMonth('bogus'));
    expect(screen.getByTestId('value')).toHaveTextContent(`[${PREV}]`);
    expect(searchMonth()).toBe(PREV);
  });

  it('DM6b: setMonth keeps other query params (e.g. ?program=)', async () => {
    window.history.replaceState(null, '', '/admin/dashboard?program=Gold');
    render(<Harness />);
    fireEvent.change(screen.getByTestId('mp'), { target: { value: ALL_TIME } });
    const sp = new URLSearchParams(window.location.search);
    expect(sp.get('program')).toBe('Gold');
    expect(sp.get('month')).toBe(ALL_TIME);
  });

  it('DM7: helpers', () => {
    expect(withMonthParam('/api/x', CUR)).toBe(`/api/x?month=${CUR}`);
    expect(withMonthParam('/api/x?program=A', ALL_TIME)).toBe('/api/x?program=A&month=all');
    expect(withMonthParam('/api/x', PREV, 'visibilityMonth')).toBe(`/api/x?visibilityMonth=${PREV}`);
    expect(isValidDashboardMonth(ALL_TIME)).toBe(true);
    expect(isValidDashboardMonth(CUR)).toBe(true);
    expect(isValidDashboardMonth(PREV)).toBe(true);
    // A year before 2000 (the API rejects it — a 2-digit year would be read as 19xx).
    expect(isValidDashboardMonth('0050-03')).toBe(false);
    expect(isValidDashboardMonth('1999-12')).toBe(false);
    expect(isValidDashboardMonth(FUTURE)).toBe(false);
    expect(isValidDashboardMonth('2026-1')).toBe(false);
    expect(isValidDashboardMonth('')).toBe(false);
    expect(dashboardMonthLabel(ALL_TIME)).toBe('All time');
    expect(dashboardMonthLabel(CUR)).toBe(monthLabel(CUR));
    expect(effectiveDashboardMonth(ALL_TIME)).toBe(CUR);
    expect(effectiveDashboardMonth(ALL_TIME, PREV)).toBe(PREV); // the server's currentMonth wins when given
    expect(effectiveDashboardMonth(PREV, CUR)).toBe(PREV);
  });

  it('DM8: dashboardMonthOptions — All time first, then the current month + the 24 before it (25), newest first, never a future month', () => {
    const opts = dashboardMonthOptions();
    expect(opts).toHaveLength(26);
    expect(opts[0]).toEqual({ value: ALL_TIME, label: 'All time' });
    expect(opts[1]).toEqual({ value: CUR, label: monthLabel(CUR) });
    expect(opts[2].value).toBe(PREV);
    const months = opts.slice(1).map((o) => o.value);
    for (const m of months) expect(m <= CUR).toBe(true);
    expect([...months].sort().reverse()).toEqual(months);
    expect(new Set(months).size).toBe(25);
    expect(opts.some((o) => o.value === FUTURE)).toBe(false);
  });

  it('DM8b: the picker always shows the active value, even one outside its list', () => {
    const old = '2001-01';
    render(<MonthPicker id="x" testId="x" value={old} onChange={() => {}} />);
    const sel = screen.getByTestId('x') as HTMLSelectElement;
    expect(sel.value).toBe(old);
    expect(screen.getByRole('option', { name: 'Jan 2001' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Month' })).toBe(sel);
  });
});
