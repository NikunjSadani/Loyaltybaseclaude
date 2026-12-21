/// <reference types="vitest/globals" />
/**
 * Owner 2026-12-16 (Bajaj staging, 375 px): the top-3 podium cut names to "V.." and the line under each name
 * read a zonal manager's name ("Sukanta Das") as if it were a territory.
 * LBP1: the podium shows the FULL name (not first-word only) in a wrapping, ≤2-line block — no `truncate`.
 * LBP2: the line under each name is "Reports to: <direct manager>" on the podium, the "You" hero and the list
 *       rows — wrapping (≤2 lines), never truncated, no map pin.
 * LBP3: no manager / vacant → the line is hidden everywhere (never "Reports to:" with a blank or "(vacant) …").
 * LBP4 (audit 2026-12-16): the table header says "Name · Reports to" only when at least one row has a manager line;
 *       else just "Name".
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

import SalesLeaderboardPage from '../page';

afterEach(() => { vi.unstubAllGlobals(); });

const entries = [
  { userId: 'u-v', name: 'VIKRAM SINGH RATHORE', reportsTo: 'SUKANTA DAS', achievementPct: 92, activeOutlets: 12, change: 0, isMe: false },
  { userId: 'u-s', name: 'SURESH KUMAR', reportsTo: 'RAVI KUMAR', achievementPct: 78, activeOutlets: 9, change: 0, isMe: true },
  { userId: 'u-a', name: 'ALKESH NAGORE', reportsTo: '', achievementPct: null, status: 'NO_DATA', activeOutlets: 4, change: 0, isMe: false },
  { userId: 'u-x', name: 'X REP', reportsTo: '(vacant) SO002', achievementPct: null, status: 'NO_TARGET', activeOutlets: 1, change: 0, isMe: false },
];
const body = { success: true, data: { tabs: [{ id: 'm1', name: 'Mgr' }], selectedTabId: 'm1', entries } };
const stub = () => vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(body) }));

describe('Sales Leaderboard — podium + "Reports to" at 375 px', () => {
  it('LBP1: podium name is the full name, wrapping (line-clamp-2, break-words), never truncated', async () => {
    stub();
    render(<SalesLeaderboardPage />);
    const name = await screen.findByTestId('lb-podium-name-u-v');
    expect(name.textContent).toBe('VIKRAM SINGH RATHORE');
    expect(name.className).toContain('line-clamp-2');
    expect(name.className).toContain('break-words');
    expect(name.className).not.toContain('truncate');
  });

  it('LBP2: "Reports to: <manager>" on podium, hero and list rows — wrapping, no pin', async () => {
    stub();
    const { container } = render(<SalesLeaderboardPage />);
    const pod = await screen.findByTestId('lb-podium-reports-to-u-v');
    expect(pod.textContent).toBe('Reports to: SUKANTA DAS');
    expect(pod.className).toContain('line-clamp-2');
    expect(pod.className).not.toContain('truncate');
    expect(screen.getByTestId('lb-hero-reports-to').textContent).toBe('Reports to: RAVI KUMAR');
    const row = screen.getByTestId('lb-reports-to-u-s');
    expect(row.textContent).toBe('Reports to: RAVI KUMAR');
    expect(row.className).not.toContain('truncate');
    expect(container.querySelectorAll('svg.lucide-map-pin').length).toBe(0);
    expect(screen.getByText('Name · Reports to')).toBeInTheDocument();
  });

  it('LBP3: no manager / vacant → no line anywhere (never a blank "Reports to:" or a placeholder)', async () => {
    stub();
    render(<SalesLeaderboardPage />);
    await screen.findByTestId('lb-podium-name-u-a');
    expect(screen.queryByTestId('lb-podium-reports-to-u-a')).toBeNull();
    expect(screen.queryByTestId('lb-reports-to-u-a')).toBeNull();
    expect(screen.queryByTestId('lb-reports-to-u-x')).toBeNull();
    expect(document.body.textContent).not.toMatch(/vacant/i);
    expect(document.body.textContent).not.toMatch(/Reports to:\s*(Reports|$)/);
  });

  it('LBP4: no row has a (non-vacant) manager → the header is just "Name"', async () => {
    const none = entries.map((e) => ({ ...e, reportsTo: e.userId === 'u-x' ? '(vacant) SO002' : '' }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ ...body, data: { ...body.data, entries: none } }) }));
    render(<SalesLeaderboardPage />);
    await screen.findByTestId('lb-podium-name-u-v');
    expect(screen.getByTestId('lb-table-name-header').textContent).toBe('Name');
    expect(screen.queryByText('Name · Reports to')).toBeNull();
  });

  it('LBP4b: at least one row has a manager → "Name · Reports to"', async () => {
    stub();
    render(<SalesLeaderboardPage />);
    await screen.findByTestId('lb-podium-name-u-v');
    expect(screen.getByTestId('lb-table-name-header').textContent).toBe('Name · Reports to');
  });

  it('LBP5 (2026-12-21): a manager literally named "Vacant" (Deoleo) → line hidden', async () => {
    const v = entries.map((e) => ({ ...e, reportsTo: e.userId === 'u-s' ? '  VACANT ' : e.userId === 'u-v' ? 'Vacant - North' : e.reportsTo }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ ...body, data: { ...body.data, entries: v } }) }));
    render(<SalesLeaderboardPage />);
    await screen.findByTestId('lb-podium-name-u-v');
    expect(screen.queryByTestId('lb-hero-reports-to')).toBeNull();
    expect(screen.queryByTestId('lb-reports-to-u-s')).toBeNull();
    expect(screen.queryByTestId('lb-podium-reports-to-u-v')).toBeNull();
    expect(document.body.textContent).not.toMatch(/vacant/i);
  });

  it('LBP6 (2026-12-21): hero with "No sales yet" keeps the value box small + capped so the name keeps its width', async () => {
    const ns = entries.map((e) => (e.isMe ? { ...e, achievementPct: null, status: 'NO_DATA' } : e));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ ...body, data: { ...body.data, entries: ns } }) }));
    render(<SalesLeaderboardPage />);
    const value = await screen.findByTestId('lb-hero-value');
    expect(value.className).toContain('max-w-[6.5rem]');
    const p = value.querySelector('p')!;
    expect(p.textContent).toBe('No sales yet');
    expect(p.className).toContain('text-sm');
    expect(p.className).not.toContain('text-3xl');
  });

  it('LBP7 (2026-12-21): your own list row wraps (no truncate) and the "You" badge never splits', async () => {
    stub();
    render(<SalesLeaderboardPage />);
    const name = await screen.findByTestId('lb-name-u-s');
    expect(name.className).not.toContain('truncate');
    expect(name.className).toContain('break-words');
    expect(name.querySelector('span')!.className).toContain('whitespace-nowrap');
  });
});
