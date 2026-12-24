/// <reference types="vitest/globals" />
/**
 * /scratch/allocate — "Allocate/Retrieve Cards" rebuilt to the old app's layout (owner 2026-12-07, "best of both worlds"):
 * My Card Balance (sales + pool columns), Card Management (operation buttons, "Allocation to" role filter, "Which HQ"
 * tick boxes + search, "Employee HQ" picker "ERP ID – Name", club "(N available)", Number of Cards, one button), the
 * new-app safety (confirm + server preview, idempotency keys, server wording, removed-user retrieval, deep link,
 * closed campaign, MIS read-only) and the Card Distribution Overview slot.
 * Run: npx vitest run src/app/scratch/allocate --maxWorkers=2 --minWorkers=1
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
// The overview tree is built and tested separately — here we only check the page hands it the team view.
const treeProps = vi.hoisted(() => ({ last: null as unknown }));
vi.mock('../_components/distribution-tree', () => ({
  CardDistributionTree: ({ view }: { view: unknown }) => {
    treeProps.last = view;
    return <div data-testid="distribution-tree-stub" />;
  },
}));

import ScratchAllocatePage from '../page';
import { ScratchCampaignSwitch, ScratchHeaderCampaignContext } from '../../_components/scratch-campaign-switch';

type Bal = { received: number; allocated: number; held: number; selfRedeemed: number; teamRedeemed: number };
const Z: Bal = { received: 0, allocated: 0, held: 0, selfRedeemed: 0, teamRedeemed: 0 };
const b = (x: Partial<Bal> = {}): Bal => ({ ...Z, ...x });
const person = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, name, employeeCode: `E-${id}`, levelName: 'SO', levelCode: 'SO', level: 3, reportingToId: 'me', reportingToName: 'Asha',
  isActive: true, removed: false, balances: { g: b(), s: b() }, ...extra,
});
const ASM = { levelName: 'ASM', levelCode: 'ASM', level: 2 };

const CLUBS = [{ id: 'g', name: 'Gold', sortOrder: 1 }, { id: 's', name: 'Silver', sortOrder: 2 }];
const ME = person('me', 'Asha', {
  levelName: 'RSM', levelCode: 'RSM', level: 1, reportingToId: null,
  balances: { g: b({ received: 20, allocated: 8, held: 12, selfRedeemed: 1, teamRedeemed: 4 }), s: b() },
});
// me → Arun (ASM) → Ravi (SO, holds Gold 3 + Silver 2), Kiran (SO, inactive); me → Anil (ASM) → Meena (SO)
const MEMBERS = [
  person('a1', 'Arun', { ...ASM }),
  person('a2', 'Anil', { ...ASM }),
  person('s1', 'Ravi', { reportingToId: 'a1', balances: { g: b({ received: 3, held: 3, selfRedeemed: 2 }), s: b({ received: 2, held: 2 }) } }),
  person('s2', 'Meena', { reportingToId: 'a2' }),
  person('s3', 'Kiran', { reportingToId: 'a1', isActive: false }),
];
const GONE = person('r', 'Gone Guy', { removed: true, reportingToId: 'a1', balances: { g: b({ received: 5, held: 5, selfRedeemed: 1 }), s: b() } });

const VIEW = {
  campaign: { id: 'c1', name: 'Diwali', code: 'DIW', liveState: 'LIVE', live: true, closedMessage: null },
  clubs: CLUBS,
  actor: { kind: 'SALES', canMove: true, me: ME },
  pool: null,
  members: MEMBERS,
  removedHolders: [GONE],
  removedHeldTotal: 5,
};
const POOL_VIEW = { ...VIEW, actor: { kind: 'POOL', canMove: true, me: null }, pool: { g: { inPool: 40, allocatedFromPool: 60 } } };

const MOVE = (kind: 'ALLOCATE' | 'RETRIEVE', message: string, extra = {}) => ({
  ok: true as const,
  data: { allocationId: 'al1', kind, replayed: false, clubId: 'g', clubName: 'Gold', count: 2, from: null, to: null, hops: [], levelsDropped: [], message, ...extra },
});
const PREVIEW = (summary: string, extra = {}) => ({
  ok: true as const,
  data: {
    clubId: 'g', clubName: 'Gold', requested: 2, available: 3, short: false, from: { id: 's1', name: 'Ravi', employeeCode: 'E-s1', removed: false },
    to: { id: 'me', name: 'Asha', employeeCode: 'E-me', removed: false }, wholePathReversed: 0, levelsDropped: [], summary, ...extra,
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  treeProps.last = null;
  api.campaigns.mockResolvedValue({ ok: true, data: [{ id: 'c1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE', live: true }] });
  api.team.mockResolvedValue({ ok: true, data: VIEW });
});
afterEach(() => window.history.replaceState(null, '', '/'));

const pickerOptions = (prefix: string) => {
  fireEvent.focus(screen.getByTestId(`${prefix}-input`));
  fireEvent.click(screen.getByTestId(`${prefix}-input`));
  const list = screen.queryByTestId(`${prefix}-list`);
  const opts = list ? within(list).queryAllByRole('option').map((o) => o.textContent) : [];
  fireEvent.keyDown(screen.getByTestId(`${prefix}-input`), { key: 'Escape' });
  return opts;
};
function pick(prefix: string, label: string) {
  fireEvent.focus(screen.getByTestId(`${prefix}-input`));
  fireEvent.click(screen.getByTestId(`${prefix}-input`));
  fireEvent.mouseDown(screen.getByTestId(`${prefix}-option-${label}`));
}
const cells = (row: HTMLElement) => within(row).getAllByRole('cell').map((c) => c.textContent);
const clubOptions = () => within(screen.getByLabelText('Club') as HTMLSelectElement).getAllByRole('option').map((o) => o.textContent);
const ready = () => screen.findByRole('heading', { name: 'Card Management' });

describe('/scratch/allocate — old layout', () => {
  describe('1. My Card Balance', () => {
    it('SALES: one table, every club, the old columns and figures; no figure boxes or club buttons', async () => {
      render(<ScratchAllocatePage />);
      const table = await screen.findByRole('table', { name: 'My Card Balance' });
      expect(screen.getByText('Your current card allocation across all clubs')).toBeInTheDocument();
      expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
        'Club', 'Received', 'Allocated', 'Self Redeemed', 'Total Redeemed', 'Available to Allocate',
      ]);
      expect(within(screen.getByTestId('all-clubs-row-g')).getByRole('rowheader')).toHaveTextContent('Gold');
      // Total Redeemed = self 1 + team 4; Available to Allocate = held 12
      expect(cells(screen.getByTestId('all-clubs-row-g'))).toEqual(['20', '8', '1', '5', '12']);
      expect(cells(screen.getByTestId('all-clubs-row-s'))).toEqual(['0', '0', '0', '0', '0']);
      expect(screen.queryByRole('group', { name: 'Your balance' })).toBeNull();
      expect(screen.queryByRole('group', { name: 'Club' })).toBeNull();
    });

    it('SALES: counts use Indian digit grouping', async () => {
      api.team.mockResolvedValue({ ok: true, data: { ...VIEW, actor: { ...VIEW.actor, me: { ...ME, balances: { g: b({ received: 1234567, held: 1234567 }), s: b() } } } } });
      render(<ScratchAllocatePage />);
      await screen.findByRole('table', { name: 'My Card Balance' });
      expect(cells(screen.getByTestId('all-clubs-row-g'))).toEqual(['12,34,567', '0', '0', '0', '12,34,567']);
    });

    it('POOL: Total cards / Allocated / Total Redeemed / Available; "—" where the server sent no pool figure', async () => {
      api.team.mockResolvedValue({ ok: true, data: POOL_VIEW });
      render(<ScratchAllocatePage />);
      const table = await screen.findByRole('table', { name: 'Card Balance — campaign pool' });
      expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
        'Club', 'Total cards', 'Allocated', 'Total Redeemed', 'Available to Allocate',
      ]);
      // total = 40 in pool + 60 allocated; redeemed = 60 allocated − held by anyone (Ravi 3 + Gone Guy 5) = 52
      expect(cells(screen.getByTestId('all-clubs-row-g'))).toEqual(['100', '60', '52', '40']);
      expect(cells(screen.getByTestId('all-clubs-row-s'))).toEqual(['—', '—', '—', '—']);
      expect(within(table).queryByText('Self Redeemed')).toBeNull();
    });
  });

  describe('2. Card Management — filters + picker', () => {
    it('Operation buttons with aria-pressed; "Allocation to" lists All Roles + every level below me', async () => {
      render(<ScratchAllocatePage />);
      await ready();
      expect(screen.getByRole('button', { name: '+ Allocate Cards', pressed: true })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '− Retrieve Cards', pressed: false })).toBeInTheDocument();
      const role = screen.getByLabelText('Allocation to') as HTMLSelectElement;
      expect(within(role).getAllByRole('option').map((o) => o.textContent)).toEqual(['All Roles', 'ASM', 'SO']);
      // no HQ filter until a role is picked
      expect(screen.queryByText('Which HQ (Filter by)')).toBeNull();
    });

    it('Employee HQ shows "ERP ID – Name"; inactive people are named, not silently dropped', async () => {
      render(<ScratchAllocatePage />);
      await ready();
      expect(pickerOptions('employee-hq')).toEqual(['E-a1 – Arun', 'E-a2 – Anil', 'E-s1 – Ravi', 'E-s2 – Meena']);
      expect(screen.getByText(/Not listed \(inactive — cards cannot be allocated to them\): E-s3 – Kiran/)).toBeInTheDocument();
    });

    it('role filter narrows the picker; HQ ticks narrow it to the ticked managers; Clear All; search', async () => {
      render(<ScratchAllocatePage />);
      await ready();
      fireEvent.change(screen.getByLabelText('Allocation to'), { target: { value: 'SO' } });
      expect(pickerOptions('employee-hq')).toEqual(['E-s1 – Ravi', 'E-s2 – Meena']);
      expect(screen.getByText('Which HQ (Filter by)')).toBeInTheDocument();
      const arun = screen.getByRole('checkbox', { name: 'E-a1 – Arun (ASM)' });
      expect(screen.getByRole('checkbox', { name: 'E-a2 – Anil (ASM)' })).not.toBeChecked();
      fireEvent.click(arun);
      expect(arun).toBeChecked();
      expect(pickerOptions('employee-hq')).toEqual(['E-s1 – Ravi']);
      fireEvent.click(screen.getByRole('button', { name: 'Clear All (1 selected)' }));
      expect(pickerOptions('employee-hq')).toEqual(['E-s1 – Ravi', 'E-s2 – Meena']);
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search managers' }), { target: { value: 'e-a2' } });
      expect(screen.queryByRole('checkbox', { name: 'E-a1 – Arun (ASM)' })).toBeNull();
      expect(screen.getByRole('checkbox', { name: 'E-a2 – Anil (ASM)' })).toBeInTheDocument();
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search managers' }), { target: { value: 'zzz' } });
      expect(screen.getByText('No manager matches “zzz”.')).toBeInTheDocument();
    });

    it('POOL: managers above the role show as an accordion at the top level, tick boxes on the direct managers', async () => {
      const r1 = person('r1', 'Rohan', { levelName: 'RSM', levelCode: 'RSM', level: 1, reportingToId: null });
      const members = [r1, ...MEMBERS.map((m) => (m.levelCode === 'ASM' ? { ...m, reportingToId: 'r1' } : m))];
      api.team.mockResolvedValue({ ok: true, data: { ...POOL_VIEW, members } });
      render(<ScratchAllocatePage />);
      await ready();
      const role = screen.getByLabelText('Allocation to') as HTMLSelectElement;
      expect(within(role).getAllByRole('option').map((o) => o.textContent)).toEqual(['All Roles', 'RSM', 'ASM', 'SO']);
      fireEvent.change(role, { target: { value: 'SO' } });
      const head = screen.getByRole('button', { name: 'E-r1 – Rohan (RSM)' });
      expect(head).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByRole('checkbox', { name: 'E-a2 – Anil (ASM)' })).toBeNull();
      fireEvent.click(head);
      expect(head).toHaveAttribute('aria-expanded', 'true');
      fireEvent.click(screen.getByRole('checkbox', { name: 'E-a2 – Anil (ASM)' }));
      expect(pickerOptions('employee-hq')).toEqual(['E-s2 – Meena']);
      // Rohan is not directly above an SO — no tick box for him
      expect(screen.queryByRole('checkbox', { name: 'E-r1 – Rohan (RSM)' })).toBeNull();
    });

    it('club dropdown: Allocate = what I hold; Retrieve = what the chosen person holds', async () => {
      render(<ScratchAllocatePage />);
      await ready();
      expect(clubOptions()).toEqual(['Gold (12 available)', 'Silver (0 available)']);
      fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
      expect(screen.getByRole('button', { name: '− Retrieve Cards', pressed: true })).toBeInTheDocument();
      expect(pickerOptions('employee-hq')).toEqual(['E-s1 – Ravi']); // only people below who hold cards
      expect(clubOptions()).toEqual(['Gold', 'Silver']); // nobody chosen yet
      pick('employee-hq', 'E-s1 – Ravi');
      expect(clubOptions()).toEqual(['Gold (3 available)', 'Silver (2 available)']);
    });

    it('POOL: club dropdown shows the pool stock; a club without a pool figure shows no made-up number', async () => {
      api.team.mockResolvedValue({ ok: true, data: POOL_VIEW });
      render(<ScratchAllocatePage />);
      await ready();
      expect(clubOptions()).toEqual(['Gold (40 available)', 'Silver (stock not known)']);
    });
  });

  describe('2. Card Management — moves', () => {
    it('allocate: pick → count → confirm → server message; balances reloaded; one idempotency key per intended move', async () => {
      api.allocate
        .mockResolvedValueOnce({ ok: false, status: 409, message: 'You hold only 1 free Gold card right now — 2 requested. Nothing was moved.' })
        .mockResolvedValueOnce(MOVE('ALLOCATE', '2 Gold cards allocated from Asha to Ravi.'));
      render(<ScratchAllocatePage />);
      await ready();
      pick('employee-hq', 'E-s1 – Ravi');
      fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '2' } });
      fireEvent.click(submitButton('Allocate Cards'));
      fireEvent.click(await screen.findByRole('button', { name: 'Confirm allocation' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('You hold only 1 free Gold card right now — 2 requested. Nothing was moved.');
      // retry the SAME move → same key (server replays rather than doubling)
      fireEvent.click(submitButton('Allocate Cards'));
      fireEvent.click(await screen.findByRole('button', { name: 'Confirm allocation' }));
      expect(await screen.findByText('2 Gold cards allocated from Asha to Ravi.')).toBeInTheDocument();
      expect(api.allocate).toHaveBeenCalledTimes(2);
      const [k1, k2] = api.allocate.mock.calls.map((c) => c[1].idempotencyKey);
      expect(k1).toBe(k2);
      expect(api.allocate).toHaveBeenLastCalledWith('c1', expect.objectContaining({ clubId: 'g', toSalesUserId: 's1', count: 2 }));
      await waitFor(() => expect(api.team).toHaveBeenCalledTimes(2));
    });

    it('a new move gets a new key', async () => {
      api.allocate.mockResolvedValue({ ok: false, status: 409, message: 'Nothing was moved.' });
      render(<ScratchAllocatePage />);
      await ready();
      pick('employee-hq', 'E-s1 – Ravi');
      fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '2' } });
      fireEvent.click(submitButton('Allocate Cards'));
      fireEvent.click(await screen.findByRole('button', { name: 'Confirm allocation' }));
      await screen.findByRole('alert');
      fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '3' } });
      fireEvent.click(submitButton('Allocate Cards'));
      fireEvent.click(await screen.findByRole('button', { name: 'Confirm allocation' }));
      await waitFor(() => expect(api.allocate).toHaveBeenCalledTimes(2));
      const [k1, k2] = api.allocate.mock.calls.map((c) => c[1].idempotencyKey);
      expect(k1).not.toBe(k2);
    });

    it('a count above what I hold is stopped early with the reason', async () => {
      render(<ScratchAllocatePage />);
      await ready();
      pick('employee-hq', 'E-s1 – Ravi');
      fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '13' } });
      expect(screen.getByText('Only 12 cards available.')).toBeInTheDocument();
      expect(submitButton('Allocate Cards')).toBeDisabled();
    });

    it('the success message survives the in-place balance refresh (no unmount)', async () => {
      let release!: () => void;
      api.allocate.mockResolvedValue(MOVE('ALLOCATE', '2 Gold cards allocated from Asha to Ravi.'));
      render(<ScratchAllocatePage />);
      await ready();
      api.team.mockImplementationOnce(() => new Promise((res) => (release = () => res({ ok: true, data: VIEW }))));
      pick('employee-hq', 'E-s1 – Ravi');
      fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '2' } });
      fireEvent.click(submitButton('Allocate Cards'));
      fireEvent.click(await screen.findByRole('button', { name: 'Confirm allocation' }));
      expect(await screen.findByText('2 Gold cards allocated from Asha to Ravi.')).toBeInTheDocument();
      expect(screen.queryByText('Loading balances…')).toBeNull();
      await act(async () => release());
      expect(screen.getByText('2 Gold cards allocated from Asha to Ravi.')).toBeInTheDocument();
    });

    it('retrieve from the team: server preview (levels that drop) → confirm → server message', async () => {
      api.previewRetrieval.mockResolvedValue(PREVIEW('2 Gold cards will move from Ravi to you. These counts drop: Ravi −2, Arun −2.'));
      api.retrieve.mockResolvedValue(MOVE('RETRIEVE', '2 Gold cards retrieved from Ravi to Asha.', { levelsDropped: [{ person: { id: 'a1', name: 'Arun', employeeCode: 'E-a1', removed: false }, count: 2 }] }));
      render(<ScratchAllocatePage />);
      await ready();
      fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
      pick('employee-hq', 'E-s1 – Ravi');
      fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '2' } });
      fireEvent.click(submitButton('Retrieve Cards'));
      expect(await screen.findByText(/These counts drop: Ravi −2, Arun −2/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm retrieval' }));
      expect(await screen.findByText('2 Gold cards retrieved from Ravi to Asha.')).toBeInTheDocument();
      expect(screen.getByText(/Counts reduced: Arun −2/)).toBeInTheDocument();
      expect(api.retrieve).toHaveBeenCalledWith('c1', expect.objectContaining({ fromSalesUserId: 's1', count: 2, clubId: 'g', idempotencyKey: expect.any(String) }));
      expect(screen.getByTestId('employee-hq-input')).toHaveValue('');
    });

    it('a retrieve above what the person holds is stopped early', async () => {
      render(<ScratchAllocatePage />);
      await ready();
      fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
      pick('employee-hq', 'E-s1 – Ravi');
      fireEvent.change(screen.getByLabelText('Club'), { target: { value: 's' } });
      fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '3' } });
      expect(screen.getByText('Only 2 cards available.')).toBeInTheDocument();
      expect(submitButton('Retrieve Cards')).toBeDisabled();
    });

    it('removed user: the list button opens Retrieve with them + their club chosen; preview → confirm', async () => {
      api.previewRetrieval.mockResolvedValue(PREVIEW('2 Gold cards will move from Gone Guy to you. These counts drop: Gone Guy (removed) −2, Arun −2.'));
      api.retrieve.mockResolvedValue(MOVE('RETRIEVE', '2 Gold cards retrieved from Gone Guy to Asha.', { levelsDropped: [{ person: { id: 'r', name: 'Gone Guy', employeeCode: null, removed: true }, count: 2 }] }));
      render(<ScratchAllocatePage />);
      expect(await screen.findByText('Cards held by removed users: 5')).toBeInTheDocument();
      expect(screen.getByText('E-r – Gone Guy — holds Gold 5')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Retrieve from Gone Guy' }));
      await waitFor(() => expect(screen.getByTestId('retrieve-removed-input')).toHaveValue('E-r – Gone Guy (removed)'));
      expect(screen.getByRole('button', { name: '− Retrieve Cards', pressed: true })).toBeInTheDocument();
      expect(screen.getByLabelText('Club')).toHaveValue('g');
      expect(clubOptions()).toEqual(['Gold (5 available)', 'Silver (0 available)']);
      fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '2' } });
      fireEvent.click(submitButton('Retrieve Cards'));
      expect(await screen.findByText(/Gone Guy \(removed\) −2, Arun −2/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm retrieval' }));
      expect(await screen.findByText('2 Gold cards retrieved from Gone Guy to Asha.')).toBeInTheDocument();
      expect(api.retrieve).toHaveBeenCalledWith('c1', expect.objectContaining({ fromSalesUserId: 'r', count: 2, clubId: 'g' }));
    });

    it('a short preview is shown as an error, with no confirm', async () => {
      api.previewRetrieval.mockResolvedValue(PREVIEW('Ravi now holds only 1 Gold card — 2 requested.', { short: true }));
      render(<ScratchAllocatePage />);
      await ready();
      fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
      pick('employee-hq', 'E-s1 – Ravi');
      fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '2' } });
      fireEvent.click(submitButton('Retrieve Cards'));
      expect(await screen.findByRole('alert')).toHaveTextContent('Ravi now holds only 1 Gold card — 2 requested.');
      expect(screen.queryByRole('button', { name: 'Confirm retrieval' })).toBeNull();
    });

    it('dashboard deep link ?retrieveFrom= preselects Retrieve + person + club', async () => {
      window.history.replaceState(null, '', '/scratch/allocate?campaign=c1&club=s&retrieveFrom=s1');
      render(<ScratchAllocatePage />);
      await waitFor(() => expect(screen.getByTestId('employee-hq-input')).toHaveValue('E-s1 – Ravi'));
      expect(screen.getByRole('button', { name: '− Retrieve Cards', pressed: true })).toBeInTheDocument();
      expect(screen.getByLabelText('Club')).toHaveValue('s');
    });

    it('deep link to someone holding nothing says so loudly (no silent pass-through)', async () => {
      window.history.replaceState(null, '', '/scratch/allocate?campaign=c1&retrieveFrom=s2');
      render(<ScratchAllocatePage />);
      expect(await screen.findByText('Meena holds no cards you can take back right now.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '− Retrieve Cards', pressed: true })).toBeInTheDocument();
    });
  });

  describe('roles + states', () => {
    it('MIS: read-only — pool balance, no Card Management, no retrieve buttons', async () => {
      api.team.mockResolvedValue({ ok: true, data: { ...POOL_VIEW, actor: { kind: 'READ', canMove: false, me: null } } });
      render(<ScratchAllocatePage />);
      expect(await screen.findByText(/View only/)).toBeInTheDocument();
      expect(screen.getByRole('table', { name: 'Card Balance — campaign pool' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Card Management' })).toBeNull();
      expect(screen.queryByRole('button', { name: /Retrieve from/ })).toBeNull();
      expect(screen.getByTestId('distribution-tree-stub')).toBeInTheDocument();
    });

    it('closed campaign: banner with the reason, no Card Management', async () => {
      api.team.mockResolvedValue({
        ok: true,
        data: { ...VIEW, campaign: { ...VIEW.campaign, live: false, liveState: 'ENDED', closedMessage: 'Allocation and retrieval are closed: This campaign has ended.' }, actor: { ...VIEW.actor, canMove: false } },
      });
      render(<ScratchAllocatePage />);
      expect(await screen.findByText('Allocation and retrieval are closed: This campaign has ended.')).toBeInTheDocument();
      expect(screen.getByTestId('allocate-closed')).toHaveAttribute('role', 'status');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Card Management' })).toBeNull();
      expect(screen.queryByRole('button', { name: /Retrieve from/ })).toBeNull();
    });

    it('switched off, head office: a note, and Card Management + Excel stay open (owner 2026-12-24)', async () => {
      const openNote = 'This campaign is switched off. Head office and Gifsy can still allocate and retrieve cards.';
      api.team.mockResolvedValue({
        ok: true,
        data: { ...VIEW, campaign: { ...VIEW.campaign, live: false, liveState: 'SWITCHED_OFF', closedMessage: null, openNote }, actor: { ...VIEW.actor, kind: 'POOL', me: null, canMove: true }, pool: { k1: { inPool: 5, allocatedFromPool: 0 } } },
      });
      render(<ScratchAllocatePage />);
      expect(await screen.findByTestId('allocate-before-live')).toHaveTextContent(openNote);
      expect(screen.queryByTestId('allocate-closed')).toBeNull();
      expect(screen.getByRole('heading', { name: 'Card Management' })).toBeInTheDocument();
      expect(screen.getByTestId('bulk-allocate')).toBeInTheDocument();
    });

    it('warning at the top (old wording) and the overview tree gets the team view', async () => {
      render(<ScratchAllocatePage />);
      const note = await screen.findByTestId('allocate-used-for-good-warning');
      expect(note).toHaveTextContent('⚠️ Scratch card will be blocked for future use once it is redeemed, irrespective of whether transaction is approved or declined.');
      expect(note).not.toHaveTextContent(/Retrieving only/);
      fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
      expect(screen.getByTestId('op-help')).toHaveTextContent(/Retrieving only takes back cards that have not been given to an outlet yet/);
      expect(screen.getByTestId('distribution-tree-stub')).toBeInTheDocument();
      expect(treeProps.last).toBe(VIEW);
    });

    it('SALES with no team: the picker says nobody reports to you', async () => {
      api.team.mockResolvedValue({ ok: true, data: { ...VIEW, members: [], removedHolders: [], removedHeldTotal: 0 } });
      render(<ScratchAllocatePage />);
      await ready();
      expect(screen.getByText('Nobody reports to you, so there is nobody to allocate to.')).toBeInTheDocument();
      expect(screen.queryByText(/Cards held by removed users/)).toBeNull();
    });

    it('a failed load shows the server message with Retry', async () => {
      api.campaigns.mockResolvedValueOnce({ ok: false, message: 'Scratch cards are not switched on for this brand.' });
      render(<ScratchAllocatePage />);
      expect(await screen.findByRole('alert')).toHaveTextContent('Scratch cards are not switched on for this brand.');
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText('Cards held by removed users: 5')).toBeInTheDocument();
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
    afterEach(() => localStorage.clear());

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

describe('audit fixes (2026-12-07)', () => {
  const C1 = { id: 'c1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE', live: true, closedReason: null, clubs: [] };
  const C2 = { id: 'c2', name: 'Holi', code: 'HOL', startsAt: '', endsAt: '', liveState: 'LIVE', live: true, closedReason: null, clubs: [] };
  afterEach(() => localStorage.clear());

  it('1 pool Total Redeemed = allocated − held by anyone; "—" when a holder has no row or the sum is negative', async () => {
    const noRow = { ...MEMBERS[2], balances: { g: b({ held: 3 }) } }; // Ravi has no Silver row
    api.team.mockResolvedValue({
      ok: true,
      data: { ...POOL_VIEW, members: [MEMBERS[0], noRow], removedHolders: [], pool: { g: { inPool: 0, allocatedFromPool: 2 }, s: { inPool: 5, allocatedFromPool: 9 } } },
    });
    render(<ScratchAllocatePage />);
    await screen.findByRole('table', { name: 'Card Balance — campaign pool' });
    expect(cells(screen.getByTestId('all-clubs-row-g'))[2]).toBe('—'); // 2 − 3 < 0 → inconsistent
    expect(cells(screen.getByTestId('all-clubs-row-s'))[2]).toBe('—'); // a holder has no Silver row
  });

  it('15 neither a personal nor a pool balance → a plain line, not an empty card', async () => {
    api.team.mockResolvedValue({ ok: true, data: { ...POOL_VIEW, pool: null } });
    render(<ScratchAllocatePage />);
    expect(await screen.findByText('No balance to show for this campaign.')).toBeInTheDocument();
  });

  it('2 HQ ticks follow the old DIRECT-manager rule (a ticked grand-manager does not pull in people further down)', async () => {
    const r1 = person('r1', 'Rohan', { levelName: 'RSM', levelCode: 'RSM', level: 1, reportingToId: null });
    const sunil = person('s4', 'Sunil', { reportingToId: 'r1' });
    const members = [r1, ...MEMBERS.map((m) => (m.levelCode === 'ASM' ? { ...m, reportingToId: 'r1' } : m)), sunil];
    api.team.mockResolvedValue({ ok: true, data: { ...POOL_VIEW, members } });
    render(<ScratchAllocatePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Allocation to'), { target: { value: 'SO' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'E-r1 – Rohan (RSM)' }));
    expect(pickerOptions('employee-hq')).toEqual(['E-s4 – Sunil']);
  });

  it('2 every level of the HQ tree folds (top starts closed, deeper levels open)', async () => {
    const members = [
      person('r1', 'Rohan', { levelName: 'RSM', levelCode: 'RSM', level: 1, reportingToId: null }),
      person('a1', 'Arun', { ...ASM, reportingToId: 'r1' }),
      person('t1', 'Tara', { levelName: 'TL', levelCode: 'TL', level: 3, reportingToId: 'a1' }),
      person('s1', 'Ravi', { level: 4, reportingToId: 't1' }),
    ];
    api.team.mockResolvedValue({ ok: true, data: { ...POOL_VIEW, members, removedHolders: [] } });
    render(<ScratchAllocatePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Allocation to'), { target: { value: 'SO' } });
    fireEvent.click(screen.getByRole('button', { name: 'E-r1 – Rohan (RSM)' }));
    const arun = screen.getByRole('button', { name: 'E-a1 – Arun (ASM)' });
    expect(arun).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('checkbox', { name: 'E-t1 – Tara (TL)' })).toBeInTheDocument();
    fireEvent.click(arun);
    expect(arun).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('checkbox', { name: 'E-t1 – Tara (TL)' })).toBeNull();
  });

  it('2 a reportingTo loop still shows every manager once (no hang) and ticks still work', async () => {
    const members = [
      person('a1', 'Arun', { ...ASM, reportingToId: 'a2' }),
      person('a2', 'Anil', { ...ASM, reportingToId: 'a1' }),
      person('s1', 'Ravi', { reportingToId: 'a1' }),
    ];
    api.team.mockResolvedValue({ ok: true, data: { ...VIEW, members, removedHolders: [], removedHeldTotal: 0 } });
    render(<ScratchAllocatePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Allocation to'), { target: { value: 'SO' } });
    fireEvent.click(screen.getByRole('button', { name: 'E-a2 – Anil (ASM)' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'E-a1 – Arun (ASM)' }));
    expect(pickerOptions('employee-hq')).toEqual(['E-s1 – Ravi']);
    expect(screen.getAllByText(/E-a1 – Arun/)).toHaveLength(1);
  });

  it('3 while ticking, people whose manager is not listed are counted out loud', async () => {
    const zoe = person('s5', 'Zoe', { reportingToId: 'gone-mgr' });
    api.team.mockResolvedValue({ ok: true, data: { ...VIEW, members: [...MEMBERS, zoe] } });
    render(<ScratchAllocatePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Allocation to'), { target: { value: 'SO' } });
    expect(screen.queryByTestId('hq-unmanaged')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'E-a1 – Arun (ASM)' }));
    expect(screen.getByTestId('hq-unmanaged')).toHaveTextContent('1 person isn’t under any listed manager — clear the ticks to see them.');
  });

  describe('removed managers from removedPeople (server 2026-12-07+)', () => {
    // me → Arun (ASM) → Ravi ; me → Gone Boss (REMOVED ASM) → Zoe, Zara (live SOs, Zara holds Gold 4)
    const BOSS = person('gb', 'Gone Boss', { ...ASM, removed: true, balances: { g: b({ teamRedeemed: 3 }), s: b() } });
    const ZOE = person('z1', 'Zoe', { reportingToId: 'gb' });
    const ZARA = person('z2', 'Zara', { reportingToId: 'gb', balances: { g: b({ received: 4, held: 4 }), s: b() } });
    const members = [MEMBERS[0], MEMBERS[2], ZOE, ZARA];
    const withRemoved = (extra = {}) => ({ ...VIEW, members, removedHolders: [], removedPeople: [BOSS], removedHeldTotal: 0, ...extra });

    it('a removed direct manager is tickable in Which HQ (tagged "(removed)") and reaches their live people', async () => {
      api.team.mockResolvedValue({ ok: true, data: withRemoved() });
      render(<ScratchAllocatePage />);
      await ready();
      fireEvent.change(screen.getByLabelText('Allocation to'), { target: { value: 'SO' } });
      const boss = screen.getByRole('checkbox', { name: 'E-gb – Gone Boss (ASM) (removed)' });
      fireEvent.click(boss);
      expect(pickerOptions('employee-hq')).toEqual(['E-z1 – Zoe', 'E-z2 – Zara']);
      expect(screen.queryByTestId('hq-unmanaged')).toBeNull();
      // Recipients stay live people only — the removed manager is never offered.
      fireEvent.click(screen.getByRole('button', { name: 'Clear All (1 selected)' }));
      fireEvent.change(screen.getByLabelText('Allocation to'), { target: { value: '' } });
      expect(pickerOptions('employee-hq')).not.toContain('E-gb – Gone Boss');
      expect(pickerOptions('employee-hq').some((o) => o?.includes('Gone Boss'))).toBe(false);
      // "Allocation to" lists only levels of live people, top level first (depth walks through the removed manager).
      const role = screen.getByLabelText('Allocation to') as HTMLSelectElement;
      expect(within(role).getAllByRole('option').map((o) => o.textContent)).toEqual(['All Roles', 'ASM', 'SO']);
    });

    it('Retrieve: live holders under a removed manager are reachable via the removed manager tick', async () => {
      api.team.mockResolvedValue({ ok: true, data: withRemoved() });
      render(<ScratchAllocatePage />);
      await ready();
      fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
      fireEvent.change(screen.getByLabelText('Allocation to'), { target: { value: 'SO' } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'E-gb – Gone Boss (ASM) (removed)' }));
      expect(pickerOptions('employee-hq')).toEqual(['E-z2 – Zara']);
    });

    it('the tree receives removedPeople; pool Total Redeemed still = allocated − Σheld (removed managers hold 0)', async () => {
      const holder = person('rh', 'Gone Rep', { removed: true, reportingToId: 'gb', balances: { g: b({ held: 5 }), s: b() } });
      api.team.mockResolvedValue({
        ok: true,
        data: { ...POOL_VIEW, members, removedPeople: [BOSS, holder], removedHolders: [holder], removedHeldTotal: 5 },
      });
      render(<ScratchAllocatePage />);
      await screen.findByRole('table', { name: 'Card Balance — campaign pool' });
      // 60 allocated − (Ravi 3 + Zara 4 + Gone Rep 5) = 48 — the removed manager adds nothing, the holder counts once.
      expect(cells(screen.getByTestId('all-clubs-row-g'))[2]).toBe('48');
      expect((treeProps.last as { removedPeople: unknown[] }).removedPeople).toHaveLength(2);
    });
  });

  it('4 deep link for another campaign is dropped with a note', async () => {
    window.history.replaceState(null, '', '/scratch/allocate?campaign=c9&retrieveFrom=s1');
    render(<ScratchAllocatePage />);
    expect(await screen.findByTestId('allocate-link-note')).toHaveTextContent(/different campaign/);
    expect(screen.getByRole('button', { name: '+ Allocate Cards', pressed: true })).toBeInTheDocument();
    expect(screen.getByTestId('employee-hq-input')).toHaveValue('');
  });

  it('4 deep link on a closed campaign says retrieval cannot be done', async () => {
    window.history.replaceState(null, '', '/scratch/allocate?campaign=c1&retrieveFrom=s1');
    api.team.mockResolvedValue({ ok: true, data: { ...VIEW, campaign: { ...VIEW.campaign, live: false, liveState: 'ENDED', closedMessage: 'Closed.' }, actor: { ...VIEW.actor, canMove: false } } });
    render(<ScratchAllocatePage />);
    expect(await screen.findByTestId('allocate-link-note')).toHaveTextContent('Cards cannot be retrieved from the link because this campaign is closed.');
  });

  it('the campaign ends while the page is open: says nothing was moved, and reloads into the closed state', async () => {
    window.history.replaceState(null, '', '/scratch/allocate?campaign=c1');
    render(<ScratchAllocatePage />);
    await ready();
    pick('employee-hq', 'E-s1 – Ravi');
    fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '2' } });
    fireEvent.click(submitButton('Allocate Cards'));
    api.allocate.mockResolvedValue({ ok: false, message: 'Allocation and retrieval are closed: This campaign has ended.', status: 409 });
    api.team.mockResolvedValue({ ok: true, data: { ...VIEW, campaign: { ...VIEW.campaign, live: false, liveState: 'ENDED', closedMessage: 'Allocation and retrieval are closed: This campaign has ended.' }, actor: { ...VIEW.actor, canMove: false } } });
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm allocation' }));
    expect(await screen.findByTestId('allocate-link-note')).toHaveTextContent('Nothing was moved. Allocation and retrieval are closed');
    expect(await screen.findByTestId('allocate-closed')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Card Management' })).toBeNull();
  });

  it('4 a header switch during the first load does not hand the link to the other campaign', async () => {
    window.history.replaceState(null, '', '/scratch/allocate?campaign=c1&retrieveFrom=s1');
    api.campaigns.mockResolvedValue({ ok: true, data: [C1, C2] });
    let releaseC1!: () => void;
    api.team.mockImplementation((id: string) =>
      id === 'c1'
        ? new Promise((res) => (releaseC1 = () => res({ ok: true, data: VIEW })))
        : Promise.resolve({ ok: true, data: { ...VIEW, campaign: { ...VIEW.campaign, id: 'c2', name: 'Holi' } } }),
    );
    render(
      <ScratchHeaderCampaignContext.Provider value={true}>
        <ScratchCampaignSwitch campaigns={[C1, C2] as never} />
        <ScratchAllocatePage />
      </ScratchHeaderCampaignContext.Provider>,
    );
    await waitFor(() => expect(api.team).toHaveBeenCalledWith('c1'));
    fireEvent.click(within(screen.getByRole('group', { name: 'Campaign' })).getByRole('button', { name: 'Holi' }));
    expect(await screen.findByTestId('allocate-link-note')).toHaveTextContent(/different campaign/);
    await act(async () => releaseC1());
    expect(screen.getByRole('button', { name: '+ Allocate Cards', pressed: true })).toBeInTheDocument();
    expect(screen.getByTestId('employee-hq-input')).toHaveValue('');
  });

  it('4 the prefill is cleared once applied — a reload of the team does not re-apply it', async () => {
    window.history.replaceState(null, '', '/scratch/allocate?campaign=c1&retrieveFrom=s1');
    api.campaigns.mockResolvedValue({ ok: true, data: [C1, C2] });
    api.team.mockImplementation(async (id: string) => ({ ok: true, data: { ...VIEW, campaign: { ...VIEW.campaign, id } } }));
    render(<ScratchAllocatePage />);
    await waitFor(() => expect(screen.getByTestId('employee-hq-input')).toHaveValue('E-s1 – Ravi'));
    const select = screen.getByTestId('allocate-campaign-select');
    fireEvent.change(select, { target: { value: 'c2' } });
    await waitFor(() => expect(api.team).toHaveBeenLastCalledWith('c2'));
    fireEvent.change(screen.getByTestId('allocate-campaign-select'), { target: { value: 'c1' } });
    await waitFor(() => expect(api.team).toHaveBeenLastCalledWith('c1'));
    expect(await screen.findByRole('button', { name: '+ Allocate Cards', pressed: true })).toBeInTheDocument();
    expect(screen.getByTestId('employee-hq-input')).toHaveValue('');
  });

  it('5 the removed-users Retrieve button scrolls Card Management into view and focuses Retrieve', async () => {
    const scroll = vi.fn();
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      render(<ScratchAllocatePage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Retrieve from Gone Guy' }));
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: '− Retrieve Cards' })));
      expect(scroll).toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = orig;
    }
  });

  it('6 retrieve: picking someone with none of the current club switches to a club they hold', async () => {
    const meena = { ...MEMBERS[3], balances: { g: b(), s: b({ received: 4, held: 4 }) } };
    api.team.mockResolvedValue({ ok: true, data: { ...VIEW, members: [MEMBERS[0], MEMBERS[1], MEMBERS[2], meena] } });
    render(<ScratchAllocatePage />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
    expect(screen.getByLabelText('Club')).toHaveValue('g');
    pick('employee-hq', 'E-s2 – Meena');
    expect(screen.getByLabelText('Club')).toHaveValue('s');
  });

  it('7 retrieve with a filter on and nobody holding: "Nobody matching these filters holds cards."', async () => {
    render(<ScratchAllocatePage />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
    fireEvent.change(screen.getByLabelText('Allocation to'), { target: { value: 'ASM' } });
    expect(screen.getByText('Nobody matching these filters holds cards.')).toBeInTheDocument();
  });

  it('8 unknown pool stock: no made-up "Only 0"; the submit is blocked with the reason', async () => {
    api.team.mockResolvedValue({ ok: true, data: POOL_VIEW });
    render(<ScratchAllocatePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Club'), { target: { value: 's' } });
    pick('employee-hq', 'E-s1 – Ravi');
    fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '1' } });
    expect(screen.getByText(/The pool stock for Silver is not known right now/)).toBeInTheDocument();
    expect(screen.queryByText(/Only 0 cards/)).toBeNull();
    expect(submitButton('Allocate Cards')).toBeDisabled();
  });

  it('9 + 11 confirm shows the count with Indian grouping; after success focus lands on the message', async () => {
    api.team.mockResolvedValue({ ok: true, data: { ...VIEW, actor: { ...VIEW.actor, me: { ...ME, balances: { g: b({ received: 5000, held: 5000 }), s: b() } } } } });
    api.allocate.mockResolvedValue(MOVE('ALLOCATE', '1,500 Gold cards allocated.'));
    render(<ScratchAllocatePage />);
    await ready();
    pick('employee-hq', 'E-s1 – Ravi');
    fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: ' 1500 ' } });
    fireEvent.click(submitButton('Allocate Cards'));
    expect(await screen.findByText('1,500 Gold cards to E-s1 – Ravi.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm allocation' }));
    const msg = await screen.findByTestId('move-success');
    expect(api.allocate).toHaveBeenCalledWith('c1', expect.objectContaining({ count: 1500 }));
    await waitFor(() => expect(document.activeElement).toBe(msg));
  });

  it('10 a chosen person hidden by a new tick is cleared (with the count), not kept invisibly', async () => {
    render(<ScratchAllocatePage />);
    await ready();
    fireEvent.change(screen.getByLabelText('Allocation to'), { target: { value: 'SO' } });
    pick('employee-hq', 'E-s2 – Meena');
    fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'E-a1 – Arun (ASM)' }));
    await waitFor(() => expect(screen.getByTestId('employee-hq-input')).toHaveValue(''));
    expect(screen.getByLabelText('Number of Cards')).toHaveValue('');
    expect(submitButton('Allocate Cards')).toBeDisabled();
  });

  it('14 one search wording on the page', async () => {
    render(<ScratchAllocatePage />);
    await ready();
    expect(screen.getByTestId('employee-hq-input')).toHaveAttribute('placeholder', 'Search by name or ERP ID…');
    fireEvent.change(screen.getByLabelText('Allocation to'), { target: { value: 'SO' } });
    expect(screen.getByRole('searchbox', { name: 'Search managers' })).toHaveAttribute('placeholder', 'Search by name or ERP ID…');
    fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
    expect(screen.getByTestId('retrieve-removed-input')).toHaveAttribute('placeholder', 'Search by name or ERP ID…');
  });

  it('16 both search pickers render as visible, full-width, tappable fields (Pladis staging 2026-12-14)', async () => {
    render(<ScratchAllocatePage />);
    await ready();
    const fieldClasses = ['w-full', 'min-h-11', 'border', 'border-gray-300', 'bg-gray-50', 'focus:bg-white', 'pl-3', 'pr-16'];
    const hq = screen.getByTestId('employee-hq-input');
    expect(hq).toHaveClass(...fieldClasses);
    // pr-16 (room for clear/chevron) must survive — no px-* that tailwind-merge would let win.
    expect(hq.className).not.toMatch(/\bpx-/);
    fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
    expect(screen.getByTestId('retrieve-removed-input')).toHaveClass(...fieldClasses);
  });
});

describe('zonal admin (ZTMSE, 2026-12-10)', () => {
  // ZTMSE Tara holds Gold 9; zone = Zara (ZNM) → Ravi (RSM) → Xavi (XSR, holds Gold 3)
  const ZT = person('zt', 'Tara', { levelName: 'ZTMSE', levelCode: 'ZONAL', level: 50, isZonal: true, reportingToId: 'nsm', balances: { g: b({ received: 12, allocated: 3, held: 9 }), s: b() } });
  const ZONE = [
    person('znm', 'Zara', { levelName: 'ZNM', levelCode: 'ZNM', level: 2, reportingToId: 'nsm' }),
    person('rsm', 'Ravi', { levelName: 'RSM', levelCode: 'RSM', level: 3, reportingToId: 'znm' }),
    person('xsr', 'Xavi', { levelName: 'XSR', levelCode: 'XSR', level: 5, reportingToId: 'rsm', balances: { g: b({ received: 3, held: 3 }), s: b() } }),
  ];
  const zonal = (status: string, znm = true, members = ZONE) => ({
    ...VIEW,
    actor: { kind: 'ZONAL', canMove: true, me: ZT, zone: { znm: znm ? { id: 'znm', name: 'Zara', employeeCode: 'E-znm', removed: false } : null, status, label: 'ZTMSE' } },
    pool: null,
    members,
    removedHolders: [],
    removedHeldTotal: 0,
  });

  it('banner names the zone; My Card Balance = own stock; picker = zone members; allocate sends the request', async () => {
    api.team.mockResolvedValue({ ok: true, data: zonal('OK') });
    api.allocate.mockResolvedValue(MOVE('ALLOCATE', '2 Gold cards allocated from Tara to Xavi.'));
    render(<ScratchAllocatePage />);
    await ready();
    expect(screen.getByTestId('allocate-zone-banner')).toHaveTextContent('Your zone: Zara (E-znm) and everyone below them.');
    expect(screen.getByTestId('allocate-zone-banner')).toHaveAttribute('data-tone', 'info');
    expect(cells(screen.getByTestId('all-clubs-row-g'))).toEqual(['12', '3', '0', '0', '9']);
    expect(pickerOptions('employee-hq')).toEqual(['E-znm – Zara', 'E-rsm – Ravi', 'E-xsr – Xavi']);
    expect(clubOptions()[0]).toMatch(/Gold.*9/);
    pick('employee-hq', 'E-xsr – Xavi');
    fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '2' } });
    fireEvent.click(submitButton('Allocate Cards'));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm allocation' }));
    await waitFor(() => expect(api.allocate).toHaveBeenCalledWith('c1', expect.objectContaining({ clubId: 'g', toSalesUserId: 'xsr', count: 2 })));
  });

  it('zone not set: a loud banner, nobody to give to, and the reason in place of the picker list', async () => {
    api.team.mockResolvedValue({ ok: true, data: zonal('NO_ZONE', false, []) });
    render(<ScratchAllocatePage />);
    await ready();
    expect(screen.getByTestId('allocate-zone-banner')).toHaveTextContent('Zone not set — ask head office to pick your ZNM on the Employee hierarchy page.');
    expect(screen.getByTestId('allocate-zone-banner')).toHaveAttribute('data-tone', 'warn');
    expect(pickerOptions('employee-hq')).toEqual([]);
    expect(screen.getByText(/You cannot give cards until head office sets your zone/)).toBeInTheDocument();
  });

  it('removed ZNM: cannot give (says why) but can still take back from the zone', async () => {
    api.team.mockResolvedValue({ ok: true, data: zonal('ZNM_REMOVED') });
    render(<ScratchAllocatePage />);
    await ready();
    expect(screen.getByTestId('allocate-zone-banner')).toHaveTextContent(/has been removed/);
    expect(pickerOptions('employee-hq')).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
    expect(pickerOptions('employee-hq')).toEqual(['E-xsr – Xavi']);
  });

  it('retrieve preview for cards someone else gave into the zone explains the route', async () => {
    api.team.mockResolvedValue({ ok: true, data: zonal('OK') });
    api.previewRetrieval.mockResolvedValue(PREVIEW('2 Gold cards will move from Xavi to you.', { wholePathReversed: 2 }));
    render(<ScratchAllocatePage />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: '− Retrieve Cards' }));
    pick('employee-hq', 'E-xsr – Xavi');
    fireEvent.change(screen.getByLabelText('Number of Cards'), { target: { value: '2' } });
    fireEvent.click(submitButton('Retrieve Cards'));
    expect(await screen.findByTestId('zonal-retrieve-note')).toHaveTextContent('given into your zone by someone else (the NSM, head office or another ZTMSE)');
  });

  it('an NSM sees the ZTMSE as a recipient labelled with the client label only', async () => {
    const nsmView = { ...VIEW, members: [...MEMBERS, person('zt', 'Tara', { levelName: 'ZTMSE', levelCode: 'ZONAL', level: 50, isZonal: true })] };
    api.team.mockResolvedValue({ ok: true, data: nsmView });
    render(<ScratchAllocatePage />);
    await ready();
    const role = screen.getByLabelText('Allocation to') as HTMLSelectElement;
    expect(within(role).getAllByRole('option').map((o) => o.textContent)).toContain('ZTMSE');
    expect(within(role).getAllByRole('option').map((o) => o.textContent)).not.toContain('ZTMSE (ZONAL)');
    expect(screen.queryByTestId('allocate-zone-banner')).toBeNull();
  });
});

/** The full-width submit button (not the aria-pressed Operation toggle of the same name). */
function submitButton(name: string): HTMLElement {
  const all = screen.getAllByRole('button', { name });
  const hit = all.find((b) => !b.hasAttribute('aria-pressed'));
  if (!hit) throw new Error(`no submit button "${name}"`);
  return hit;
}
