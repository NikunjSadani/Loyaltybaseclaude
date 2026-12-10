/// <reference types="vitest/globals" />
/**
 * Card Distribution Overview (old app's hierarchy table): header structure, per-club values, tree roots for
 * SALES vs POOL, expand/collapse, expand all, search keeps ancestors, removed/inactive tags, empty states, cycles.
 * Run: npx vitest run src/app/scratch/allocate/_components --maxWorkers=2 --minWorkers=1
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { ScratchTeamPerson, ScratchTeamView } from '@/lib/scratch/allocation';
import { CardDistributionTree, buildDistributionTree } from '../distribution-tree';

const b = (received: number, selfRedeemed = 0, teamRedeemed = 0) => ({ received, allocated: 0, held: 0, selfRedeemed, teamRedeemed });

function person(id: string, name: string, reportingToId: string | null, extra: Partial<ScratchTeamPerson> = {}): ScratchTeamPerson {
  return {
    id,
    name,
    employeeCode: `E-${id}`,
    levelName: 'SO',
    levelCode: 'SO',
    level: 4,
    reportingToId,
    reportingToName: null,
    isActive: true,
    removed: false,
    balances: {},
    ...extra,
  };
}

function view(members: ScratchTeamPerson[], extra: Partial<ScratchTeamView> = {}, kind: 'SALES' | 'POOL' | 'READ' = 'SALES'): ScratchTeamView {
  return {
    campaign: { id: 'c1', name: 'Diwali', code: 'DIW', liveState: 'LIVE', live: true, closedMessage: null },
    // Deliberately out of order: the table must follow sortOrder.
    clubs: [
      { id: 's', name: 'Silver', sortOrder: 2 },
      { id: 'g', name: 'Gold', sortOrder: 1 },
    ],
    actor: { kind, canMove: kind !== 'READ', me: kind === 'SALES' ? person('me', 'Asha', null) : null },
    pool: kind === 'SALES' ? null : {},
    members,
    removedHolders: [],
    removedHeldTotal: 0,
    ...extra,
  };
}

// me → asm (ASM) → so1, so2 ; so1 → dsr1
const TEAM = [
  person('asm', 'Ravi', 'me', { levelName: 'ASM', levelCode: 'ASM', level: 3, balances: { g: b(50, 1, 9), s: b(20, 0, 2) } }),
  person('so1', 'Meena', 'asm', { balances: { g: b(30, 2, 5) } }),
  person('so2', 'Kiran', 'asm', { balances: { g: b(10) } }),
  person('dsr1', 'Deepak', 'so1', { levelName: 'DSR', levelCode: 'DSR', level: 5, balances: { g: b(12, 5) } }),
];

const row = (id: string) => screen.queryByTestId(`distribution-row-${id}`);

describe('CardDistributionTree', () => {
  it('renders the title, description and the two-row header with one column pair per club in sortOrder', async () => {
    render(<CardDistributionTree view={view(TEAM)} />);
    expect(await screen.findByText('Card Distribution Overview', { selector: 'h3' })).toBeInTheDocument();
    expect(screen.getByText('Hierarchical view of card allocation for users below you')).toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'Card Distribution Overview' });
    const headRows = within(table).getAllByRole('row').slice(0, 2);
    const top = within(headRows[0]).getAllByRole('columnheader');
    expect(top.map((h) => h.textContent)).toEqual(['User', 'Role', 'Gold', 'Silver']);
    expect(top[0]).toHaveAttribute('rowspan', '2');
    expect(top[1]).toHaveAttribute('rowspan', '2');
    expect(top[2]).toHaveAttribute('colspan', '2');
    expect(top[3]).toHaveAttribute('colspan', '2');
    expect(within(headRows[1]).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Allocated',
      'Redeemed',
      'Allocated',
      'Redeemed',
    ]);
    expect(screen.getByTestId('distribution-legend')).toHaveTextContent(/Allocated.*reached this person/);
    expect(screen.getByTestId('distribution-legend')).toHaveTextContent(/Redeemed.*anyone below them/);
    expect(screen.getByTestId('distribution-scroll').className).toContain('overflow-x-auto');
  });

  it('shows Allocated = received and Redeemed = self + team per club; missing club balance is 0', async () => {
    render(<CardDistributionTree view={view(TEAM)} />);
    expect(await screen.findByTestId('alloc-asm-g')).toHaveTextContent('50');
    expect(screen.getByTestId('redeemed-asm-g')).toHaveTextContent('10');
    expect(screen.getByTestId('alloc-asm-s')).toHaveTextContent('20');
    expect(screen.getByTestId('redeemed-asm-s')).toHaveTextContent('2');
    const r = row('asm')!;
    expect(within(r).getByText('Ravi')).toBeInTheDocument();
    expect(within(r).getByText('E-asm')).toBeInTheDocument();
    expect(within(r).getByText('ASM')).toBeInTheDocument();
  });

  it('SALES: roots are the direct reports; children hidden until expanded; expand/collapse toggles', async () => {
    render(<CardDistributionTree view={view(TEAM)} />);
    await screen.findByTestId('distribution-row-asm');
    expect(row('so1')).toBeNull();
    const btn = screen.getByRole('button', { name: 'Show team of Ravi' });
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(btn);
    expect(await screen.findByTestId('distribution-row-so1')).toBeInTheDocument();
    expect(row('so2')).toBeInTheDocument();
    expect(row('dsr1')).toBeNull();
    const hide = screen.getByRole('button', { name: 'Hide team of Ravi' });
    expect(hide).toHaveAttribute('aria-expanded', 'true');
    // Leaf rows have no chevron.
    expect(screen.queryByRole('button', { name: /team of Kiran/ })).toBeNull();
    fireEvent.click(hide);
    expect(row('so1')).toBeNull();
  });

  it('POOL: roots are the top of the hierarchy, with whole-team wording', async () => {
    const top = person('rsm', 'Top Boss', null, { level: 2 });
    const members = [top, ...TEAM.map((m) => (m.id === 'asm' ? { ...m, reportingToId: 'rsm' } : m))];
    render(<CardDistributionTree view={view(members, {}, 'POOL')} />);
    expect(await screen.findByText('Hierarchical view of card allocation for the whole sales team')).toBeInTheDocument();
    expect(row('rsm')).toBeInTheDocument();
    expect(row('asm')).toBeNull();
    const t = buildDistributionTree(view(members, {}, 'POOL'));
    expect(t.roots).toEqual(['rsm']);
    expect(t.nodes.get('dsr1')!.depth).toBe(3);
  });

  it('Expand all shows every row in tree order; Collapse all goes back to roots', async () => {
    render(<CardDistributionTree view={view(TEAM)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Expand all' }));
    const ids = screen.getAllByTestId(/^distribution-row-/).map((r) => r.getAttribute('data-testid'));
    // asm, then its children by level then name (Kiran, Meena), Meena's child right after her.
    expect(ids).toEqual(['distribution-row-asm', 'distribution-row-so2', 'distribution-row-so1', 'distribution-row-dsr1']);
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    expect(screen.getAllByTestId(/^distribution-row-/)).toHaveLength(1);
  });

  it('search keeps matching rows plus their ancestors, auto-expanded; clearing restores the tree', async () => {
    render(<CardDistributionTree view={view(TEAM)} />);
    const box = await screen.findByLabelText('Search by name or ERP ID');
    fireEvent.change(box, { target: { value: 'deep' } });
    expect(await screen.findByTestId('distribution-row-dsr1')).toBeInTheDocument();
    expect(row('so1')).toBeInTheDocument();
    expect(row('asm')).toBeInTheDocument();
    expect(row('so2')).toBeNull();
    expect(screen.getByRole('button', { name: 'Hide team of Meena' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('distribution-search-count')).toHaveTextContent('1 person matches');
    // By employee code too.
    fireEvent.change(box, { target: { value: 'e-so2' } });
    expect(await screen.findByTestId('distribution-row-so2')).toBeInTheDocument();
    expect(row('dsr1')).toBeNull();
    fireEvent.change(box, { target: { value: 'nobody-here' } });
    expect(await screen.findByText(/No one matches/)).toBeInTheDocument();
    fireEvent.change(box, { target: { value: '' } });
    expect(await screen.findByTestId('distribution-row-asm')).toBeInTheDocument();
    expect(row('dsr1')).toBeNull();
  });

  it('shows removed holders (merged in under their manager) and marks inactive people', async () => {
    const members = [...TEAM, person('lazy', 'Sleepy', 'asm', { isActive: false })];
    const gone = person('gone', 'Gone Guy', 'asm', { removed: true, balances: { g: b(7) } });
    render(<CardDistributionTree view={view(members, { removedHolders: [gone], removedHeldTotal: 7 })} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Expand all' }));
    expect(within(row('gone')!).getByText('(removed)')).toBeInTheDocument();
    expect(screen.getByTestId('alloc-gone-g')).toHaveTextContent('7');
    expect(within(row('lazy')!).getByText('(inactive)')).toBeInTheDocument();
  });

  it('empty states: SALES and POOL wording', async () => {
    const { unmount } = render(<CardDistributionTree view={view([])} />);
    expect(await screen.findByText('No users found below your level in the hierarchy')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    unmount();
    render(<CardDistributionTree view={view([], {}, 'POOL')} />);
    expect(await screen.findByText("No one in this brand's sales team yet")).toBeInTheDocument();
  });

  it('a reportingTo loop does not hang and nobody is dropped', async () => {
    const loop = [person('x', 'Xavier', 'y'), person('y', 'Yamini', 'z'), person('z', 'Zoya', 'x'), person('self', 'Selfie', 'self')];
    const t = buildDistributionTree(view(loop));
    expect(t.order.sort()).toEqual(['self', 'x', 'y', 'z']);
    render(<CardDistributionTree view={view(loop)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Expand all' }));
    expect(screen.getAllByTestId(/^distribution-row-/)).toHaveLength(4);
    fireEvent.change(screen.getByLabelText('Search by name or ERP ID'), { target: { value: 'zoya' } });
    expect(await screen.findByTestId('distribution-row-z')).toBeInTheDocument();
  });

  it('people in a reporting loop are tagged "(reporting loop)"; people merely under a loop are not', async () => {
    const people = [person('x', 'Xavier', 'y'), person('y', 'Yamini', 'x'), person('k', 'Kid', 'x'), person('self', 'Selfie', 'self'), ...TEAM];
    const t = buildDistributionTree(view(people));
    expect(['x', 'y', 'self'].every((id) => t.nodes.get(id)!.inLoop)).toBe(true);
    expect(t.nodes.get('k')!.inLoop).toBe(false);
    expect(t.nodes.get('asm')!.inLoop).toBe(false);
    render(<CardDistributionTree view={view(people)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Expand all' }));
    expect(screen.getAllByText('(reporting loop)')).toHaveLength(3);
    expect(within(row('k')!).queryByText('(reporting loop)')).toBeNull();
  });

  it('tags roots whose manager is not in the list; real roots (reporting to the viewer / top) stay untagged', async () => {
    const orphan = person('orph', 'Orphan Olu', 'someone-removed');
    render(<CardDistributionTree view={view([...TEAM, orphan])} />);
    expect(within((await screen.findByTestId('distribution-row-orph'))).getByText('(manager not listed)')).toBeInTheDocument();
    expect(within(row('asm')!).queryByText('(manager not listed)')).toBeNull();
    const t = buildDistributionTree(view([person('top', 'Top', null), orphan], {}, 'POOL'));
    expect(t.nodes.get('top')!.managerMissing).toBe(false);
    expect(t.nodes.get('orph')!.managerMissing).toBe(true);
  });

  it('removed manager from removedPeople sits in their real place; live people under them nest beneath, no "(manager not listed)"', async () => {
    // me → soGone (REMOVED) → isr1, isr2 ; me → so2 → isrGone (REMOVED holder)
    const soGone = person('soGone', 'Gone Manager', 'me', { removed: true, level: 3, balances: { g: b(40, 0, 6) } });
    const isrGone = person('isrGone', 'Gone Rep', 'so2', { removed: true, balances: { g: b(5, 2, 1) } });
    const members = [
      person('isr1', 'Isha', 'soGone', { balances: { g: b(20, 4) } }),
      person('isr2', 'Imran', 'soGone', { balances: { g: b(20, 2) } }),
      person('so2', 'Kiran', 'me', { level: 3 }),
      person('isrUnder', 'Under Gone', 'isrGone', { balances: { g: b(1, 1) } }),
    ];
    const v = view(members, { removedPeople: [soGone, isrGone], removedHolders: [isrGone], removedHeldTotal: 5 });
    const t = buildDistributionTree(v);
    expect(t.roots.sort()).toEqual(['so2', 'soGone']);
    expect(t.nodes.get('isr1')!.parentId).toBe('soGone');
    expect(t.nodes.get('isrUnder')!.parentId).toBe('isrGone');
    expect([...t.nodes.values()].some((n) => n.managerMissing)).toBe(false);

    render(<CardDistributionTree view={v} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Expand all' }));
    expect(within(row('soGone')!).getByText('(removed)')).toBeInTheDocument();
    expect(screen.queryByText('(manager not listed)')).toBeNull();
    expect(row('isr1')).toHaveAttribute('aria-level', '2');
    // Full Redeemed for removed people (self + team), no "*" workaround, no footnote.
    expect(screen.getByTestId('redeemed-soGone-g')).toHaveTextContent(/^6$/);
    expect(screen.getByTestId('redeemed-isrGone-g')).toHaveTextContent(/^3$/);
    expect(screen.queryByTestId('distribution-legend-removed')).toBeNull();
    expect(screen.queryByTestId('distribution-legend-hidden-removed')).toBeNull();
    // Search reaches a person under a removed manager and opens that manager.
    fireEvent.change(screen.getByLabelText('Search by name or ERP ID'), { target: { value: 'isha' } });
    expect(await screen.findByTestId('distribution-row-isr1')).toBeInTheDocument();
    expect(row('soGone')).toBeInTheDocument();
  });

  it('with removedPeople present, a genuinely missing manager is still tagged "(manager not listed)"', () => {
    const orphan = person('orph', 'Orphan Olu', 'not-sent');
    const t = buildDistributionTree(view([...TEAM, orphan], { removedPeople: [] }));
    expect(t.nodes.get('orph')!.managerMissing).toBe(true);
    expect(t.nodes.get('asm')!.managerMissing).toBe(false);
  });

  it('older server (no removedPeople): removed rows show own redemptions only with a * marker and a legend footnote', async () => {
    const gone = person('gone', 'Gone Guy', 'asm', { removed: true, balances: { g: b(7, 3, 0) } });
    const { unmount } = render(<CardDistributionTree view={view(TEAM)} />);
    await screen.findByTestId('distribution-legend');
    expect(screen.queryByTestId('distribution-legend-removed')).toBeNull();
    unmount();
    render(<CardDistributionTree view={view(TEAM, { removedHolders: [gone] })} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Expand all' }));
    const cell = screen.getByTestId('redeemed-gone-g');
    expect(cell).toHaveTextContent('3*');
    expect(cell).toHaveTextContent('own redemptions only');
    expect(screen.getByTestId('redeemed-asm-g')).toHaveTextContent(/^10$/);
    expect(screen.getByTestId('distribution-legend-removed')).toHaveTextContent('Removed users: their own redemptions only');
    expect(screen.getByTestId('distribution-legend-hidden-removed')).toHaveTextContent('may include people who have been removed and are not shown');
  });

  it('accessibility + phone layout: one colgroup per club, aria-level per row, responsive indent, capped sticky column', async () => {
    render(<CardDistributionTree view={view(TEAM)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Expand all' }));
    const table = screen.getByRole('table', { name: 'Card Distribution Overview' });
    const groups = table.querySelectorAll(':scope > colgroup');
    expect(groups).toHaveLength(3); // User/Role cols + Gold + Silver
    expect(groups[1]).toHaveAttribute('span', '2');
    expect(groups[2]).toHaveAttribute('span', '2');
    expect(row('asm')).toHaveAttribute('aria-level', '1');
    expect(row('dsr1')).toHaveAttribute('aria-level', '3');
    expect(table.className).toContain('[--tree-indent:12px]');
    expect(table.className).toContain('sm:[--tree-indent:24px]');
    const head = within(row('dsr1')!).getByRole('rowheader');
    expect(head.className).toContain('max-w-[55vw]');
    expect(head.className).not.toContain('border-r');
    expect(head.className).toContain('shadow-[inset_-1px_0_0_#e5e7eb]');
    expect((head.firstElementChild as HTMLElement).style.paddingLeft).toBe('calc(var(--tree-indent, 24px) * 2)');
    // Expand button keeps a 44px target.
    expect(screen.getByRole('button', { name: 'Hide team of Ravi' }).className).toContain('h-11 w-11');
    expect(screen.getByLabelText('Search by name or ERP ID')).toHaveAttribute('placeholder', 'Search by name or ERP ID…');
  });

  it('handles ~2,000 members: builds once and renders only the roots until expanded', async () => {
    const many: ScratchTeamPerson[] = [];
    for (let i = 0; i < 40; i++) {
      many.push(person(`m${i}`, `Manager ${i}`, 'me', { level: 3 }));
      for (let j = 0; j < 49; j++) many.push(person(`m${i}-${j}`, `Rep ${i}-${j}`, `m${i}`));
    }
    render(<CardDistributionTree view={view(many)} />);
    expect(await screen.findByTestId('distribution-row-m0')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^distribution-row-/)).toHaveLength(40);
  });
});

describe('CardDistributionTree — zonal admin (ZTMSE, 2026-12-10)', () => {
  // nsm → znm → rsm → xsr ; nsm → zt (ZONAL, label "ZTMSE")
  const ZNM = person('znm', 'Zara', 'nsm', { levelName: 'ZNM', levelCode: 'ZNM', level: 2, balances: { g: b(5) } });
  const RSM = person('rsm', 'Ravi', 'znm', { levelName: 'RSM', levelCode: 'RSM', level: 3, balances: { g: b(5) } });
  const XSR = person('xsr', 'Xavi', 'rsm', { levelName: 'XSR', levelCode: 'XSR', level: 5, balances: { g: b(5, 2) } });
  const ZT = person('zt', 'Tara', 'nsm', { levelName: 'ZTMSE', levelCode: 'ZONAL', level: 50, isZonal: true, balances: { g: b(12) } });
  const zonalView = (members: ScratchTeamPerson[], znm: string | null): ScratchTeamView => ({
    ...view(members),
    actor: {
      kind: 'ZONAL',
      canMove: true,
      me: ZT,
      zone: { znm: znm ? { id: znm, name: 'Zara', employeeCode: 'E-znm', removed: false } : null, status: znm ? 'OK' : 'NO_ZONE', label: 'ZTMSE' },
    },
  });

  it('a ZTMSE sees their zone: the ZNM is the (real) root — never "(manager not listed)" — with zone wording', async () => {
    const v = zonalView([ZNM, RSM, XSR], 'znm');
    const t = buildDistributionTree(v);
    expect(t.roots).toEqual(['znm']);
    expect(t.nodes.get('znm')!.managerMissing).toBe(false);
    render(<CardDistributionTree view={v} />);
    expect(await screen.findByText('Hierarchical view of card allocation for your zone')).toBeInTheDocument();
    expect(within(row('znm')!).queryByText('(manager not listed)')).toBeNull();
  });

  it('a ZTMSE with no zone: says the zone is not set (not "nobody below you")', async () => {
    render(<CardDistributionTree view={zonalView([], null)} />);
    expect(await screen.findByTestId('distribution-empty')).toHaveTextContent('Your zone is not set — ask head office to pick your ZNM on the Employee hierarchy page');
  });

  it('NSM / HO trees list the ZTMSE under its NSM, tagged with the client label (never the internal code)', async () => {
    const nsm = person('nsm', 'Nina', null, { levelName: 'NSM', levelCode: 'NSM', level: 1 });
    const v = view([nsm, ZNM, RSM, XSR, ZT], {}, 'POOL');
    const t = buildDistributionTree(v);
    expect(t.nodes.get('zt')!.parentId).toBe('nsm');
    render(<CardDistributionTree view={v} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show team of Nina' }));
    const tag = within(row('zt')!).getByText('ZTMSE');
    expect(tag).toHaveAttribute('data-zonal', 'true');
    expect(tag).toHaveAttribute('title', 'ZTMSE — gives and takes back cards in their zone');
    expect(within(row('zt')!).queryByText('ZONAL')).toBeNull();
    expect(within(row('zt')!).getByTestId('alloc-zt-g')).toHaveTextContent('12');
  });
});
