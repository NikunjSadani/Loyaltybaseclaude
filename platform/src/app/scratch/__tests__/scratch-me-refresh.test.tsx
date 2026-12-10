/// <reference types="vitest/globals" />
/**
 * /scratch/me freshness (audit 2026-12-04): the shell's /me answer used to be read once per session, so after a Gifsy
 * admin created / switched a campaign or added a club, Dashboard / Transactions / Approvals / Payments kept showing
 * "No campaign yet" / the old "Switched off" banner / old clubs until a full reload.
 *   - a setup change calls refresh() → the pages show the new campaigns WITHOUT a loading flash (old data stays up);
 *   - window focus re-reads /me, at most once per ME_FOCUS_REFRESH_MS (30 s);
 *   - a failed background re-read keeps the old data and exposes refreshError (the shell shows it loudly).
 * Run: npx vitest run src/app/scratch/__tests__/scratch-me-refresh.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { ME_FOCUS_REFRESH_MS, ScratchMeContext, useLoadScratchMe, useRefreshScratchMe, type ScratchMeCampaign } from '@/lib/scratch/me';
import { WithScratchCampaign } from '../_components/scratch-shared';

const camp = (over: Partial<ScratchMeCampaign> = {}): ScratchMeCampaign => ({
  id: 'c1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE', live: true, closedReason: null,
  clubs: [{ id: 'k1', name: 'Gold', sortOrder: 1 }], ...over,
});
const meWith = (campaigns: ScratchMeCampaign[]) => ({
  role: 'GIFSY_ADMIN', kind: 'GIFSY', readOnly: false, seesAmounts: true, canExport: true, sales: null,
  nav: { dashboard: true, allocate: true, redeem: false, transactions: true, unclaimed: true, reports: true, setup: true, approvals: true, cardHistory: true }, campaigns,
});

type Reply = { ok: true; campaigns: ScratchMeCampaign[] } | { ok: false; message: string } | { pending: Promise<unknown> };
let replies: Reply[] = [];
const fetchMock = vi.fn(async (url: string) => {
  if (url !== '/api/scratch/me') throw new Error(`unexpected ${url}`);
  const r = replies.length > 1 ? replies.shift()! : replies[0];
  if ('pending' in r) await r.pending;
  const rr = 'pending' in r ? replies[0] : r;
  if ('ok' in rr && rr.ok) return { ok: true, status: 200, json: async () => ({ success: true, data: meWith(rr.campaigns) }) };
  return { ok: false, status: 502, json: async () => ({ success: false, error: 'message' in rr ? rr.message : 'x' }) };
});

let now = 1_000_000;

/** A shell stand-in: loads /me like the layout and shares it; the "setup" button stands in for a setup page save. */
function Shell() {
  const me = useLoadScratchMe(true);
  return (
    <ScratchMeContext.Provider value={me}>
      {me.status === 'ready' && me.refreshError && <div role="alert" data-testid="stale">{me.refreshError}</div>}
      <SetupSave />
      <WithScratchCampaign>
        {(_me, campaign) => (
          <p data-testid="campaign">
            {campaign.name} · {campaign.live ? 'live' : 'closed'} · clubs: {campaign.clubs.map((c) => c.name).join(', ')}
          </p>
        )}
      </WithScratchCampaign>
    </ScratchMeContext.Provider>
  );
}
function SetupSave() {
  const refresh = useRefreshScratchMe();
  return (
    <button type="button" onClick={() => void refresh()}>
      setup saved
    </button>
  );
}

beforeEach(() => {
  replies = [];
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    localStorage.clear();
  } catch {
    /* ignore */
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('/scratch/me refresh', () => {
  it('after a setup change the pages show the new campaign without a reload, and without a loading flash', async () => {
    replies = [{ ok: true, campaigns: [] }];
    render(<Shell />);
    expect(await screen.findByText('No campaign yet')).toBeInTheDocument();

    let release!: () => void;
    replies = [{ pending: new Promise<void>((r) => (release = r)) }, { ok: true, campaigns: [camp()] }];
    fireEvent.click(screen.getByRole('button', { name: 'setup saved' }));
    // While the re-read runs the old answer stays on screen — no "Loading your scratch cards…" flash.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByText('No campaign yet')).toBeInTheDocument();
    expect(screen.queryByText(/Loading your scratch cards/)).not.toBeInTheDocument();
    await act(async () => release());
    expect(await screen.findByTestId('campaign')).toHaveTextContent('Diwali · live · clubs: Gold');
  });

  it('a switched-off campaign and a new club show after the refresh (same campaign stays chosen)', async () => {
    replies = [{ ok: true, campaigns: [camp()] }];
    render(<Shell />);
    expect(await screen.findByTestId('campaign')).toHaveTextContent('Diwali · live · clubs: Gold');
    replies = [{ ok: true, campaigns: [camp({ live: false, liveState: 'SWITCHED_OFF', clubs: [{ id: 'k1', name: 'Gold', sortOrder: 1 }, { id: 'k2', name: 'Platinum', sortOrder: 2 }] })] }];
    fireEvent.click(screen.getByRole('button', { name: 'setup saved' }));
    await waitFor(() => expect(screen.getByTestId('campaign')).toHaveTextContent('Diwali · closed · clubs: Gold, Platinum'));
  });

  it(`window focus re-reads /me, at most once per ${ME_FOCUS_REFRESH_MS / 1000} s`, async () => {
    replies = [{ ok: true, campaigns: [] }];
    render(<Shell />);
    await screen.findByText('No campaign yet');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    replies = [{ ok: true, campaigns: [camp()] }];
    now += ME_FOCUS_REFRESH_MS - 1_000; // too soon
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now += 2_000; // past the throttle window
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(await screen.findByTestId('campaign')).toHaveTextContent('Diwali');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // a second focus right after does not re-read again
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a failed background re-read keeps the old data on screen and reports the failure (never silent)', async () => {
    replies = [{ ok: true, campaigns: [camp()] }];
    render(<Shell />);
    expect(await screen.findByTestId('campaign')).toHaveTextContent('Diwali');
    replies = [{ ok: false, message: 'Bad Gateway' }];
    fireEvent.click(screen.getByRole('button', { name: 'setup saved' }));
    expect(await screen.findByTestId('stale')).toHaveTextContent('Bad Gateway');
    expect(screen.getByTestId('campaign')).toHaveTextContent('Diwali');
    // the next good read clears the warning
    replies = [{ ok: true, campaigns: [camp({ name: 'Diwali 2' })] }];
    fireEvent.click(screen.getByRole('button', { name: 'setup saved' }));
    await waitFor(() => expect(screen.queryByTestId('stale')).not.toBeInTheDocument());
    expect(screen.getByTestId('campaign')).toHaveTextContent('Diwali 2');
  });

  it('outside the shell useRefreshScratchMe is a harmless no-op', async () => {
    render(<SetupSave />);
    fireEvent.click(screen.getByRole('button', { name: 'setup saved' }));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
