/// <reference types="vitest/globals" />
/**
 * Owner 2026-12-16 (Bajaj staging, 375 px): the top-3 podium cut names to "V.." / territory to "S...".
 * LBP1: the podium shows the FULL name (not first-word only) in a wrapping, ≤2-line block — no `truncate`.
 * LBP2: a blank territory renders NO territory line / pin anywhere (never an empty pin row).
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';

import SalesLeaderboardPage from '../page';

afterEach(() => { vi.unstubAllGlobals(); });

const entries = [
  { userId: 'u-v', name: 'VIKRAM SINGH RATHORE', territory: 'Madhya Pradesh West', achievementPct: 92, activeOutlets: 12, change: 0, isMe: false },
  { userId: 'u-s', name: 'SURESH KUMAR', territory: '', achievementPct: 78, activeOutlets: 9, change: 0, isMe: true },
  { userId: 'u-a', name: 'ALKESH NAGORE', territory: '', achievementPct: null, status: 'NO_DATA', activeOutlets: 4, change: 0, isMe: false },
];
const body = { success: true, data: { tabs: [{ id: 'm1', name: 'Mgr' }], selectedTabId: 'm1', entries } };

describe('Sales Leaderboard — podium at 375 px', () => {
  it('LBP1: podium name is the full name, wrapping (line-clamp-2, break-words), never truncated', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(body) }));
    render(<SalesLeaderboardPage />);
    const name = await screen.findByTestId('lb-podium-name-u-v');
    expect(name.textContent).toBe('VIKRAM SINGH RATHORE');
    expect(name.className).toContain('line-clamp-2');
    expect(name.className).toContain('break-words');
    expect(name.className).not.toContain('truncate');
    // Territory in the podium wraps too (no single-line ellipsis).
    const terr = screen.getAllByText('Madhya Pradesh West')[0];
    expect(terr.className).not.toContain('truncate');
  });

  it('LBP2: a blank territory renders no territory text', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(body) }));
    const { container } = render(<SalesLeaderboardPage />);
    await screen.findByTestId('lb-podium-name-u-s');
    // Only the one rep with a territory gets a pin row in the full list (lucide icons render <svg class="lucide-map-pin">).
    await waitFor(() => expect(container.querySelectorAll('svg.lucide-map-pin').length).toBe(1));
  });
});
