/// <reference types="vitest/globals" />
/**
 * /scratch/allocate (WP-W4, design §7.1): balances per club, removed-users tile (M3) with one-click Retrieve,
 * allocate → confirm → server result, server refusals shown verbatim, retrieval preview text (OQ-2′ / OQ-13) before
 * confirm, closed-campaign banner with no forms (OQ-14), MIS read-only.
 * Run: npx vitest run src/app/scratch/allocate/__tests__/allocate-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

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
    expect(screen.getByRole('group', { name: 'Your balance' })).toHaveTextContent(/Held\s*12/);
    expect(screen.getByRole('group', { name: 'Your balance' })).toHaveTextContent(/Team-redeemed\s*4/);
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
});
