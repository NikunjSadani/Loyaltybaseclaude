/// <reference types="vitest/globals" />
/**
 * /scratch/allocate (WP-W4, design §7.1): balances per club, removed-users tile (M3) with one-click Retrieve,
 * allocate → confirm → server result, server refusals shown verbatim, retrieval preview text (OQ-2′ / OQ-13) before
 * confirm, closed-campaign banner with no forms (OQ-14), MIS read-only.
 * Run: npx vitest run src/app/scratch/allocate/__tests__/allocate-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';

const api = vi.hoisted(() => ({
  campaigns: vi.fn(),
  team: vi.fn(),
  removedHolders: vi.fn(),
  allocate: vi.fn(),
  previewRetrieval: vi.fn(),
  retrieve: vi.fn(),
}));
vi.mock('@/lib/scratch/allocation', async (orig) => {
  const actual = await orig<typeof import('@/lib/scratch/allocation')>();
  return { ...actual, scratchAllocationApi: api };
});

import ScratchAllocatePage from '../page';
import { ScratchCampaignSwitch, ScratchHeaderCampaignContext } from '../../_components/scratch-campaign-switch';

const bal = (held: number, extra = {}) => ({ g: { received: held, allocated: 0, held, selfRedeemed: 0, teamRedeemed: 0, ...extra } });
const person = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, name, employeeCode: `E-${id}`, levelName: 'SO', levelCode: 'SO', level: 4, reportingToId: 'me', reportingToName: 'Me',
  isActive: true, removed: false, balances: bal(0), ...extra,
});

const VIEW = {
  campaign: { id: 'c1', name: 'Diwali', code: 'DIW', liveState: 'LIVE', live: true, closedMessage: null },
  clubs: [{ id: 'g', name: 'Gold', sortOrder: 1 }],
  actor: { kind: 'SALES', canMove: true, me: person('me', 'Asha', { balances: bal(12, { selfRedeemed: 1, teamRedeemed: 4 }) }) },
  pool: null,
  members: [person('a', 'Ravi', { balances: bal(3) }), person('b', 'Meena')],
  removedHolders: [person('r', 'Gone Guy', { removed: true, balances: bal(5) })],
  removedHeldTotal: 5,
};

const MOVE = (kind: 'ALLOCATE' | 'RETRIEVE', message: string, extra = {}) => ({
  ok: true as const,
  data: { allocationId: 'al1', kind, replayed: false, clubId: 'g', clubName: 'Gold', count: 2, from: null, to: null, hops: [], levelsDropped: [], message, ...extra },
});

beforeEach(() => {
  vi.clearAllMocks();
  api.campaigns.mockResolvedValue({ ok: true, data: [{ id: 'c1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE', live: true }] });
  api.team.mockResolvedValue({ ok: true, data: VIEW });
});

function pick(prefix: string, label: string) {
  fireEvent.focus(screen.getByTestId(`${prefix}-input`));
  fireEvent.click(screen.getByTestId(`${prefix}-input`));
  fireEvent.mouseDown(screen.getByTestId(`${prefix}-option-${label}`));
}

describe('/scratch/allocate', () => {
  it('shows my balance per club, the team table and the removed-users tile', async () => {
    render(<ScratchAllocatePage />);
    expect(await screen.findByText('Cards held by removed users: 5')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Your balance' })).toHaveTextContent(/In hand\s*12/);
    expect(screen.getByRole('group', { name: 'Your balance' })).toHaveTextContent(/Redeemed by your team\s*4/);
    expect(screen.getByRole('group', { name: 'Your balance' })).toHaveTextContent(/Redeemed by you\s*1/);
    expect(screen.getByRole('group', { name: 'Your balance' })).toHaveTextContent(/Given to team\s*0/);
    expect(screen.getByText('Ravi · E-a')).toBeInTheDocument();
    expect(screen.getByText('Gone Guy · E-r')).toBeInTheDocument();
    expect(screen.getByText('Removed')).toBeInTheDocument();
  });

  it('allocate: pick → count → confirm → server message; balances reloaded', async () => {
    api.allocate.mockResolvedValue(MOVE('ALLOCATE', '2 Gold cards allocated from Asha to Ravi.'));
    render(<ScratchAllocatePage />);
    await screen.findByText('Cards held by removed users: 5');
    pick('allocate-target', 'Ravi · E-a · SO');
    fireEvent.change(screen.getByLabelText('Number of cards'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Allocate' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm allocation' }));
    expect(await screen.findByText('2 Gold cards allocated from Asha to Ravi.')).toBeInTheDocument();
    expect(api.allocate).toHaveBeenCalledWith('c1', expect.objectContaining({ clubId: 'g', toSalesUserId: 'a', count: 2, idempotencyKey: expect.any(String) }));
    expect(api.team).toHaveBeenCalledTimes(2);
  });

  it('a count above what I hold is stopped early with the reason', async () => {
    render(<ScratchAllocatePage />);
    await screen.findByText('Cards held by removed users: 5');
    pick('allocate-target', 'Ravi · E-a · SO');
    fireEvent.change(screen.getByLabelText('Number of cards'), { target: { value: '13' } });
    expect(screen.getByText('Only 12 cards available.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allocate' })).toBeDisabled();
  });

  it('server refusal is shown verbatim (never swallowed)', async () => {
    api.allocate.mockResolvedValue({ ok: false, status: 409, message: 'You hold only 1 free Gold card right now — 2 requested. Nothing was moved.' });
    render(<ScratchAllocatePage />);
    await screen.findByText('Cards held by removed users: 5');
    pick('allocate-target', 'Ravi · E-a · SO');
    fireEvent.change(screen.getByLabelText('Number of cards'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Allocate' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm allocation' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('You hold only 1 free Gold card right now — 2 requested. Nothing was moved.');
  });

  it('retrieve from a removed user via the tile: server preview (levels that drop) → confirm', async () => {
    api.previewRetrieval.mockResolvedValue({
      ok: true,
      data: {
        clubId: 'g', clubName: 'Gold', requested: 2, available: 2, short: false, from: { id: 'r', name: 'Gone Guy', employeeCode: null, removed: true },
        to: { id: 'me', name: 'Asha', employeeCode: null, removed: false }, wholePathReversed: 0, levelsDropped: [],
        summary: '2 Gold cards will move from Gone Guy to you. These counts drop: Gone Guy (removed) −2, Ravi −2.',
      },
    });
    api.retrieve.mockResolvedValue(MOVE('RETRIEVE', '2 Gold cards retrieved from Gone Guy to Asha.', { levelsDropped: [{ person: { id: 'r', name: 'Gone Guy', employeeCode: null, removed: true }, count: 2 }] }));
    render(<ScratchAllocatePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retrieve from Gone Guy' }));
    await waitFor(() => expect(screen.getByTestId('retrieve-removed-input')).toHaveValue('Gone Guy · E-r · SO (removed) — holds 5'));
    fireEvent.change(screen.getByLabelText('Number of cards'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review retrieval' }));
    expect(await screen.findByText(/These counts drop: Gone Guy \(removed\) −2, Ravi −2/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm retrieval' }));
    expect(await screen.findByText('2 Gold cards retrieved from Gone Guy to Asha.')).toBeInTheDocument();
    expect(screen.getByText(/Counts reduced: Gone Guy \(removed\) −2/)).toBeInTheDocument();
    expect(api.retrieve).toHaveBeenCalledWith('c1', expect.objectContaining({ fromSalesUserId: 'r', count: 2, clubId: 'g' }));
  });

  it('closed campaign (OQ-14): banner with the reason, no allocate/retrieve forms', async () => {
    api.team.mockResolvedValue({
      ok: true,
      data: { ...VIEW, campaign: { ...VIEW.campaign, live: false, liveState: 'ENDED', closedMessage: 'Allocation and retrieval are closed: This campaign has ended.' }, actor: { ...VIEW.actor, canMove: false } },
    });
    render(<ScratchAllocatePage />);
    expect(await screen.findByText('Allocation and retrieval are closed: This campaign has ended.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Allocate' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retrieve from/ })).not.toBeInTheDocument();
  });

  it('MIS: read-only — pool figures, no forms', async () => {
    api.team.mockResolvedValue({ ok: true, data: { ...VIEW, actor: { kind: 'READ', canMove: false, me: null }, pool: { g: { inPool: 40, allocatedFromPool: 60 } } } });
    render(<ScratchAllocatePage />);
    expect(await screen.findByText(/View only/)).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Campaign pool' })).toHaveTextContent(/In pool\s*40/);
    expect(screen.queryByRole('button', { name: 'Allocate' })).not.toBeInTheDocument();
  });

  it('a failed load shows the server message with Retry', async () => {
    api.campaigns.mockResolvedValueOnce({ ok: false, message: 'Scratch cards are not switched on for this brand.' });
    render(<ScratchAllocatePage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Scratch cards are not switched on for this brand.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Cards held by removed users: 5')).toBeInTheDocument();
  });

  describe('UI/UX audit', () => {
    afterEach(() => window.history.replaceState(null, '', '/'));

    it('the allocate success message survives the balance refresh (no unmount)', async () => {
      let release!: () => void;
      api.allocate.mockResolvedValue(MOVE('ALLOCATE', '2 Gold cards allocated from Asha to Ravi.'));
      render(<ScratchAllocatePage />);
      await screen.findByText('Cards held by removed users: 5');
      api.team.mockImplementationOnce(() => new Promise((res) => (release = () => res({ ok: true, data: VIEW }))));
      pick('allocate-target', 'Ravi · E-a · SO');
      fireEvent.change(screen.getByLabelText('Number of cards'), { target: { value: '2' } });
      fireEvent.click(screen.getByRole('button', { name: 'Allocate' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Confirm allocation' }));
      expect(await screen.findByText('2 Gold cards allocated from Asha to Ravi.')).toBeInTheDocument();
      expect(screen.queryByText('Loading balances…')).toBeNull(); // refreshing in place
      await act(async () => release());
      expect(api.team).toHaveBeenCalledTimes(2);
      expect(screen.getByText('2 Gold cards allocated from Asha to Ravi.')).toBeInTheDocument();
    });

    it('after a retrieval the pre-selected person is cleared even though they still hold cards', async () => {
      api.previewRetrieval.mockResolvedValue({
        ok: true,
        data: { clubId: 'g', clubName: 'Gold', requested: 2, available: 5, short: false, from: { id: 'r', name: 'Gone Guy', employeeCode: null, removed: true }, to: null, wholePathReversed: 0, levelsDropped: [], summary: '2 Gold cards will move.' },
      });
      api.retrieve.mockResolvedValue(MOVE('RETRIEVE', '2 Gold cards retrieved from Gone Guy to Asha.'));
      const after = { ...VIEW, removedHolders: [person('r', 'Gone Guy', { removed: true, balances: bal(3) })], removedHeldTotal: 3 };
      render(<ScratchAllocatePage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Retrieve from Gone Guy' }));
      await waitFor(() => expect(screen.getByTestId('retrieve-removed-input')).toHaveValue('Gone Guy · E-r · SO (removed) — holds 5'));
      api.team.mockResolvedValue({ ok: true, data: after });
      fireEvent.change(screen.getByLabelText('Number of cards'), { target: { value: '2' } });
      fireEvent.click(screen.getByRole('button', { name: 'Review retrieval' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Confirm retrieval' }));
      expect(await screen.findByText('2 Gold cards retrieved from Gone Guy to Asha.')).toBeInTheDocument();
      await screen.findByText('Cards held by removed users: 3');
      expect(screen.getByTestId('retrieve-removed-input')).toHaveValue('');
      expect(screen.getByText('2 Gold cards retrieved from Gone Guy to Asha.')).toBeInTheDocument();
    });

    it('dashboard deep link ?retrieveFrom= opens Retrieve with that person chosen', async () => {
      window.history.replaceState(null, '', '/scratch/allocate?campaign=c1&club=g&retrieveFrom=r');
      render(<ScratchAllocatePage />);
      await waitFor(() => expect(screen.getByTestId('retrieve-removed-input')).toHaveValue('Gone Guy · E-r · SO (removed) — holds 5'));
    });

    it('counts use Indian digit grouping in the team table', async () => {
      api.team.mockResolvedValue({ ok: true, data: { ...VIEW, members: [person('a', 'Ravi', { balances: bal(1234567) })] } });
      render(<ScratchAllocatePage />);
      expect((await screen.findAllByText('12,34,567')).length).toBeGreaterThan(0);
    });
  });

  describe('empty team text + removed-users tile (audit 2026-12-04)', () => {
    const empty = { members: [], removedHolders: [], removedHeldTotal: 0 };

    it('SALES with no team: "Nobody reports to you"; no removed-users tile when nobody removed holds cards', async () => {
      api.team.mockResolvedValue({ ok: true, data: { ...VIEW, ...empty } });
      render(<ScratchAllocatePage />);
      expect(await screen.findByText('Nobody reports to you, so there is nobody to allocate to.')).toBeInTheDocument();
      expect(screen.queryByText(/Cards held by removed users/)).not.toBeInTheDocument();
    });

    it('HO / Gifsy (pool): brand-wide wording, never "Nobody reports to you"', async () => {
      api.team.mockResolvedValue({ ok: true, data: { ...VIEW, ...empty, actor: { kind: 'POOL', canMove: true, me: null }, pool: { g: { inPool: 10, allocatedFromPool: 0 } } } });
      render(<ScratchAllocatePage />);
      expect(await screen.findByText(/There is no one in this brand’s sales team yet, so there is nobody to allocate to/)).toBeInTheDocument();
      expect(screen.queryByText(/Nobody reports to you/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Cards held by removed users/)).not.toBeInTheDocument();
    });

    it('MIS (read): brand-wide wording without the allocate hint', async () => {
      api.team.mockResolvedValue({ ok: true, data: { ...VIEW, ...empty, actor: { kind: 'READ', canMove: false, me: null }, pool: { g: { inPool: 0, allocatedFromPool: 0 } } } });
      render(<ScratchAllocatePage />);
      expect(await screen.findByText('There is no one in this brand’s sales team yet.')).toBeInTheDocument();
      expect(screen.queryByText(/Nobody reports to you/)).not.toBeInTheDocument();
    });
  });

  describe('best of both worlds (old-vs-new items 9a, 9b, 6, 8)', () => {
    const CLUBS = [{ id: 'g', name: 'Gold', sortOrder: 1 }, { id: 's', name: 'Silver', sortOrder: 2 }];
    const cells = (row: HTMLElement) => within(row).getAllByRole('cell').map((c) => c.textContent);
    const teamRow = async (name: string) => (await screen.findByText(name)).closest('tr') as HTMLElement;

    it('9a SALES: every club at once — In hand / Given to team / Redeemed by you / by your team; no pool column', async () => {
      const me = person('me', 'Asha', {
        balances: {
          g: { received: 20, allocated: 8, held: 12, selfRedeemed: 1, teamRedeemed: 4 },
          s: { received: 1500, allocated: 300, held: 1200, selfRedeemed: 7, teamRedeemed: 9 },
        },
      });
      api.team.mockResolvedValue({ ok: true, data: { ...VIEW, clubs: CLUBS, actor: { ...VIEW.actor, me } } });
      render(<ScratchAllocatePage />);
      const table = await screen.findByRole('table', { name: 'Your cards — all clubs' });
      const headers = within(table).getAllByRole('columnheader').map((h) => h.textContent);
      expect(headers).toEqual(['Club', 'In hand', 'Given to team', 'Redeemed by you', 'Redeemed by your team']);
      expect(within(screen.getByTestId('all-clubs-row-g')).getByRole('rowheader')).toHaveTextContent('Gold');
      expect(cells(screen.getByTestId('all-clubs-row-g'))).toEqual(['12', '8', '1', '4']);
      expect(cells(screen.getByTestId('all-clubs-row-s'))).toEqual(['1,200', '300', '7', '9']);
      expect(within(table).queryByText('In pool')).toBeNull();
      expect(screen.queryByRole('table', { name: 'Campaign pool — all clubs' })).toBeNull();
    });

    it('9a POOL (HO / Gifsy): In pool + Given to team per club; no personal redeemed columns', async () => {
      api.team.mockResolvedValue({
        ok: true,
        data: { ...VIEW, clubs: CLUBS, actor: { kind: 'POOL', canMove: true, me: null }, pool: { g: { inPool: 40, allocatedFromPool: 60 }, s: { inPool: 0, allocatedFromPool: 5 } } },
      });
      render(<ScratchAllocatePage />);
      const table = await screen.findByRole('table', { name: 'Campaign pool — all clubs' });
      expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Club', 'In pool', 'Given to team']);
      expect(cells(screen.getByTestId('all-clubs-row-g'))).toEqual(['40', '60']);
      expect(cells(screen.getByTestId('all-clubs-row-s'))).toEqual(['0', '5']);
      expect(within(table).queryByText('Redeemed by you')).toBeNull();
    });

    it('9b Redeemed % = (self + team redeemed) ÷ received, "—" when nothing received, with a legend', async () => {
      api.team.mockResolvedValue({
        ok: true,
        data: {
          ...VIEW,
          members: [
            person('a', 'Ravi', { balances: { g: { received: 8, allocated: 4, held: 2, selfRedeemed: 1, teamRedeemed: 1 } } }),
            person('b', 'Meena', { balances: { g: { received: 0, allocated: 0, held: 0, selfRedeemed: 0, teamRedeemed: 0 } } }),
            person('c', 'Kiran', { balances: { g: { received: 3, allocated: 2, held: 0, selfRedeemed: 1, teamRedeemed: 2 } } }),
            person('d', 'Neha', { balances: { g: { received: 3, allocated: 0, held: 2, selfRedeemed: 1, teamRedeemed: 0 } } }),
          ],
        },
      });
      render(<ScratchAllocatePage />);
      expect(cells(await teamRow('Ravi · E-a'))).toContain('25%');
      expect(screen.getByRole('columnheader', { name: 'Redeemed %' })).toBeInTheDocument();
      expect(cells(await teamRow('Meena · E-b'))).toContain('—');
      expect(cells(await teamRow('Kiran · E-c'))).toContain('100%');
      expect(cells(await teamRow('Neha · E-d'))).toContain('33%');
      expect(cells(await teamRow('Gone Guy · E-r'))).toContain('0%'); // received 5, none redeemed
      expect(screen.getByText(/Redeemed % = cards redeemed by them and their team ÷ cards they received \(— when they received none\)/)).toBeInTheDocument();
    });

    it('9b Redeemed % is floored: "<1%" for a tiny share, never "100%" unless fully redeemed', async () => {
      api.team.mockResolvedValue({
        ok: true,
        data: {
          ...VIEW,
          members: [
            person('a', 'Ravi', { balances: { g: { received: 1000, allocated: 0, held: 999, selfRedeemed: 1, teamRedeemed: 0 } } }),
            person('b', 'Meena', { balances: { g: { received: 1000, allocated: 0, held: 1, selfRedeemed: 999, teamRedeemed: 0 } } }),
            person('c', 'Kiran', { balances: { g: { received: 3, allocated: 0, held: 1, selfRedeemed: 2, teamRedeemed: 0 } } }),
          ],
        },
      });
      render(<ScratchAllocatePage />);
      expect(cells(await teamRow('Ravi · E-a'))).toContain('<1%');
      expect(cells(await teamRow('Meena · E-b'))).toContain('99%');
      expect(cells(await teamRow('Meena · E-b'))).not.toContain('100%');
      expect(cells(await teamRow('Kiran · E-c'))).toContain('66%');
    });

    it('9a POOL: a club with no pool entry shows "—", not a made-up 0 (table + tiles)', async () => {
      api.team.mockResolvedValue({
        ok: true,
        data: { ...VIEW, clubs: CLUBS, actor: { kind: 'POOL', canMove: true, me: null }, pool: { g: { inPool: 40, allocatedFromPool: 60 } } },
      });
      render(<ScratchAllocatePage />);
      await screen.findByRole('table', { name: 'Campaign pool — all clubs' });
      expect(cells(screen.getByTestId('all-clubs-row-g'))).toEqual(['40', '60']);
      expect(cells(screen.getByTestId('all-clubs-row-s'))).toEqual(['—', '—']);
      fireEvent.click(screen.getByRole('button', { name: 'Silver' }));
      const tiles = screen.getByRole('group', { name: 'Campaign pool' });
      expect(tiles).toHaveTextContent(/In pool\s*—/);
      expect(tiles).toHaveTextContent(/Given to team\s*—/);
      expect(tiles).not.toHaveTextContent(/\b0\b/);
    });

    it('2 one word per concept: "Given to team" / "Redeemed by …" — never "Allocated" / "Self-redeemed" / "Team-redeemed"', async () => {
      render(<ScratchAllocatePage />);
      await screen.findByText('Cards held by removed users: 5');
      for (const old of ['Allocated', 'Self-redeemed', 'Team-redeemed', 'Allocated from pool']) {
        expect(screen.queryByText(old)).toBeNull();
        expect(screen.queryByRole('columnheader', { name: old })).toBeNull();
      }
      expect(screen.getAllByRole('columnheader', { name: 'Given to team' }).length).toBe(2); // all-clubs + team
      expect(screen.getByRole('columnheader', { name: 'Redeemed by them' })).toBeInTheDocument();
      expect(screen.getByRole('columnheader', { name: 'Redeemed by their team' })).toBeInTheDocument();
    });

    it('6 warning: redeemed cards are used up even if rejected; retrieve only takes back cards not yet given out', async () => {
      render(<ScratchAllocatePage />);
      const note = await screen.findByTestId('allocate-used-for-good-warning');
      expect(note).toHaveTextContent(/used up for good — even if the company later rejects the redemption/);
      expect(note).toHaveTextContent(/Retrieving only takes back cards that have not been given to an outlet yet/);
    });

    it('8 label: "In hand" replaces "Held" on this screen (tile + team table)', async () => {
      render(<ScratchAllocatePage />);
      await screen.findByText('Cards held by removed users: 5');
      expect(screen.queryByText('Held')).toBeNull();
      expect(screen.getByRole('group', { name: 'Your balance' })).toHaveTextContent('In hand');
      expect(screen.getAllByRole('columnheader', { name: 'In hand' }).length).toBeGreaterThanOrEqual(2); // all-clubs + team
    });
  });

  describe('campaign follows the ONE header choice (audit 2026-12-07)', () => {
    const C1 = { id: 'c1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE', live: true, closedReason: null, clubs: [] };
    const C2 = { id: 'c2', name: 'Holi', code: 'HOL', startsAt: '', endsAt: '', liveState: 'LIVE', live: true, closedReason: null, clubs: [] };
    beforeEach(() => {
      localStorage.clear();
      window.history.replaceState(null, '', '/');
      api.campaigns.mockResolvedValue({ ok: true, data: [C1, C2] });
      api.team.mockImplementation(async (id: string) => ({ ok: true, data: { ...VIEW, campaign: { ...VIEW.campaign, id, name: id === 'c2' ? 'Holi' : 'Diwali' } } }));
    });
    afterEach(() => {
      localStorage.clear();
      window.history.replaceState(null, '', '/');
    });

    it('switching the header campaign switches Allocate; no second picker under the header', async () => {
      render(
        <ScratchHeaderCampaignContext.Provider value={true}>
          <ScratchCampaignSwitch campaigns={[C1, C2] as never} />
          <ScratchAllocatePage />
        </ScratchHeaderCampaignContext.Provider>,
      );
      await screen.findByText('Cards held by removed users: 5');
      expect(api.team).toHaveBeenLastCalledWith('c1');
      expect(screen.queryByTestId('allocate-campaign-select')).toBeNull();
      expect(screen.getByTestId('allocate-campaign')).toHaveTextContent('Diwali');
      fireEvent.click(within(screen.getByRole('group', { name: 'Campaign' })).getByRole('button', { name: 'Holi' }));
      await waitFor(() => expect(api.team).toHaveBeenLastCalledWith('c2'));
      await waitFor(() => expect(screen.getByTestId('allocate-campaign')).toHaveTextContent('Holi'));
      // the only campaign select on screen is the header's own (phone) one
      expect(screen.getAllByRole('combobox', { name: 'Campaign' })).toHaveLength(1);
    });

    it('outside the shell (no header): Allocate keeps its own select, which drives the same portal choice', async () => {
      render(<ScratchAllocatePage />);
      const select = await screen.findByTestId('allocate-campaign-select');
      await screen.findByText('Cards held by removed users: 5');
      expect(select).toHaveValue('c1');
      fireEvent.change(select, { target: { value: 'c2' } });
      await waitFor(() => expect(api.team).toHaveBeenLastCalledWith('c2'));
      expect(new URLSearchParams(window.location.search).get('c')).toBe('c2');
    });
  });
});
