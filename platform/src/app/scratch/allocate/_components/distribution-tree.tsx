'use client';
/**
 * Card Distribution Overview — the old app's hierarchy table (vibrant-fire-canvas `HierarchicalTable` /
 * `HierarchyRow`) rebuilt on the team view (`GET /api/scratch/campaigns/:id/team`).
 *
 * One row per person, every club side by side (two columns per club):
 *   Allocated = `received`                    cards that reached this person (incl. cards passed on to their team)
 *   Redeemed  = `selfRedeemed + teamRedeemed` cards redeemed by this person or anyone below them
 *
 * Tree: built once from `reportingToId` (useMemo). Roots = people whose manager is not in the list — for a sales
 * viewer that is their direct reports, for the pool / MIS view the top of the hierarchy. Removed users who still
 * hold cards (`removedHolders`), plus — from `removedPeople` (server 2026-12-07+) — removed people who redeemed cards
 * but hold none and removed managers on the chain, are merged in at their real place and tagged "(removed)" (so a
 * parent's Redeemed adds up from its visible children), so live people under a removed manager sit under them; "(manager not
 * listed)" is left only for a manager the server genuinely did not send. With `removedPeople` present every removed row
 * carries a real team figure; from an older server (no `removedPeople`) removed rows show own redemptions only, marked
 * "*" and a note says totals may include removed people not shown. People caught in a reporting loop (bad data) are
 * tagged "(reporting loop)" — the server counts each person once per loop, so each of them shows the loop's total.
 * Cycle-safe: the tree is built breadth-first
 * with a visited set, and any people left unreached (a reportingTo loop) are attached as extra roots.
 * Only rows whose ancestors are all expanded are rendered.
 * Zonal admin (ZTMSE, 2026-12-10): a zonal admin viewer sees their ZONE — the zone's ZNM is the (real) root, never
 * "(manager not listed)". In a manager / HO tree a zonal admin is listed under their NSM, their role shown by the
 * client's label (e.g. "ZTMSE").
 */
import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { balanceOf, hasRemovedTeamFigures, removedPeopleOf, type ScratchTeamPerson, type ScratchTeamView } from '@/lib/scratch/allocation';

interface TreeNode {
  person: ScratchTeamPerson;
  /** Tree parent (null for roots) — never part of a cycle. */
  parentId: string | null;
  depth: number;
  children: string[];
  /** reportingToId is set but that manager is not in the list (e.g. removed / out of scope) — shown as a root. */
  managerMissing: boolean;
  /** Part of a reportingTo loop (incl. reporting to themselves) among the listed people. */
  inLoop: boolean;
}

interface Tree {
  nodes: Map<string, TreeNode>;
  roots: string[];
  /** Every node id in display (depth-first) order. */
  order: string[];
  /** Ids of nodes that have children. */
  withChildren: string[];
}

const fmt = (n: number) => n.toLocaleString('en-IN');

function byLevelThenName(a: ScratchTeamPerson, b: ScratchTeamPerson): number {
  return (a.level ?? 99) - (b.level ?? 99) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/** Pure: build the display tree. Exported for tests. */
export function buildDistributionTree(
  view: Pick<ScratchTeamView, 'members' | 'removedHolders'> &
    Partial<Pick<ScratchTeamView, 'removedPeople'>> & { actor?: Pick<ScratchTeamView['actor'], 'me' | 'zone'> },
): Tree {
  const meId = view.actor?.me?.id ?? null;
  /** A zonal admin's zone root (their ZNM): its manager is outside the zone by design — a real root. */
  const zoneRootId = view.actor?.zone?.znm?.id ?? null;
  const people = new Map<string, ScratchTeamPerson>();
  for (const p of view.members ?? []) people.set(p.id, p);
  for (const p of removedPeopleOf(view)) if (!people.has(p.id)) people.set(p.id, p);

  const sorted = [...people.values()].sort(byLevelThenName);
  const kids = new Map<string, ScratchTeamPerson[]>();
  const rootPeople: ScratchTeamPerson[] = [];
  for (const p of sorted) {
    const mgr = p.reportingToId;
    if (mgr && mgr !== p.id && people.has(mgr)) {
      const list = kids.get(mgr);
      if (list) list.push(p);
      else kids.set(mgr, [p]);
    } else {
      rootPeople.push(p);
    }
  }

  // Loop members: follow manager pointers inside the list; meeting the current path again closes a loop (O(N)).
  const loop = new Set<string>();
  const state = new Map<string, 1 | 2>();
  for (const p of sorted) {
    if (state.has(p.id)) continue;
    const path: string[] = [];
    let cur: string | null = p.id;
    while (cur && people.has(cur) && !state.has(cur)) {
      state.set(cur, 1);
      path.push(cur);
      cur = people.get(cur)!.reportingToId;
    }
    if (cur && state.get(cur) === 1) for (let i = path.indexOf(cur); i < path.length; i++) loop.add(path[i]);
    for (const id of path) state.set(id, 2);
  }

  const nodes = new Map<string, TreeNode>();
  const roots: string[] = [];
  // Breadth-first from each root; `nodes` doubles as the visited set, so a loop can never recurse forever.
  const attach = (root: ScratchTeamPerson) => {
    if (nodes.has(root.id)) return;
    roots.push(root.id);
    const mgr = root.reportingToId;
    // The viewer's own direct reports point at the viewer (never in `members`) — those are real roots.
    const managerMissing = !!mgr && mgr !== root.id && mgr !== meId && root.id !== zoneRootId && !people.has(mgr);
    nodes.set(root.id, { person: root, parentId: null, depth: 0, children: [], managerMissing, inLoop: loop.has(root.id) });
    const queue = [root.id];
    for (let i = 0; i < queue.length; i++) {
      const parent = nodes.get(queue[i])!;
      for (const c of kids.get(queue[i]) ?? []) {
        if (nodes.has(c.id)) continue;
        nodes.set(c.id, { person: c, parentId: queue[i], depth: parent.depth + 1, children: [], managerMissing: false, inLoop: loop.has(c.id) });
        parent.children.push(c.id);
        queue.push(c.id);
      }
    }
  };
  for (const r of rootPeople) attach(r);
  // People caught in a reportingTo loop are unreachable from any root — show them as roots rather than drop them.
  for (const p of sorted) attach(p);

  const order: string[] = [];
  const stack = [...roots].reverse();
  while (stack.length) {
    const id = stack.pop()!;
    order.push(id);
    const n = nodes.get(id)!;
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
  }
  const withChildren = order.filter((id) => nodes.get(id)!.children.length > 0);
  return { nodes, roots, order, withChildren };
}

function matches(p: ScratchTeamPerson, q: string): boolean {
  return p.name.toLowerCase().includes(q) || (p.employeeCode ?? '').toLowerCase().includes(q);
}

export function CardDistributionTree({ view }: { view: ScratchTeamView }) {
  const zonal = view.actor.kind === 'ZONAL';
  const wholeTeam = view.actor.kind === 'POOL' || view.actor.kind === 'READ';
  const tree = useMemo(() => buildDistributionTree(view), [view]);
  const clubs = useMemo(() => [...view.clubs].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)), [view.clubs]);

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();

  // Search: matching rows + all their ancestors; the ancestors auto-expand.
  const search = useMemo(() => {
    if (!q) return null;
    const visible = new Set<string>();
    const open = new Set<string>();
    let hits = 0;
    for (const id of tree.order) {
      const n = tree.nodes.get(id)!;
      if (!matches(n.person, q)) continue;
      hits++;
      visible.add(id);
      // Tree parents never form a loop (built breadth-first), and we stop at an already-opened ancestor.
      for (let a = n.parentId; a && !open.has(a); a = tree.nodes.get(a)!.parentId) {
        visible.add(a);
        open.add(a);
      }
    }
    return { visible, open, hits };
  }, [q, tree]);

  // Per-search manual collapse (reset whenever the search text changes).
  const [searchClosed, setSearchClosed] = useState<{ q: string; ids: Set<string> }>({ q: '', ids: new Set() });
  const closedNow = searchClosed.q === q ? searchClosed.ids : new Set<string>();

  const isOpen = (id: string) => (search ? search.open.has(id) && !closedNow.has(id) : expanded.has(id));
  const hasVisibleChildren = (n: TreeNode) => (search ? n.children.some((c) => search.visible.has(c)) : n.children.length > 0);

  const toggle = (id: string) => {
    if (search) {
      const ids = new Set(closedNow);
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      setSearchClosed({ q, ids });
      return;
    }
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const rows: TreeNode[] = [];
  {
    const stack = [...tree.roots].filter((id) => !search || search.visible.has(id)).reverse();
    while (stack.length) {
      const id = stack.pop()!;
      const n = tree.nodes.get(id)!;
      rows.push(n);
      if (!isOpen(id)) continue;
      for (let i = n.children.length - 1; i >= 0; i--) {
        const c = n.children[i];
        if (!search || search.visible.has(c)) stack.push(c);
      }
    }
  }

  const description = zonal
    ? 'Hierarchical view of card allocation for your zone'
    : wholeTeam
      ? 'Hierarchical view of card allocation for the whole sales team'
      : 'Hierarchical view of card allocation for users below you';
  const emptyText = zonal
    ? view.actor.zone?.znm
      ? 'No one in your zone yet'
      : 'Your zone is not set — ask head office to pick your ZNM on the Employee hierarchy page'
    : wholeTeam
      ? "No one in this brand's sales team yet"
      : 'No users found below your level in the hierarchy';
  const total = tree.order.length;

  const thBase = 'px-3 py-2 font-medium text-gray-600 whitespace-nowrap';
  // Inset shadow, not border-r: with border-collapse a sticky cell's border scrolls away in Chromium.
  const stickyEdge = 'shadow-[inset_-1px_0_0_#e5e7eb]';
  const stickyHead = `sticky left-0 z-20 bg-gray-50 ${stickyEdge}`;
  // Phone: cap the sticky column so deep teams can't fill the screen; names wrap below sm.
  const stickyCell = `sticky left-0 z-10 bg-white ${stickyEdge} max-w-[55vw] sm:max-w-none`;
  // Older server: no team figure for removed users — their Redeemed is own-only, marked "*" with a footnote.
  const removedOwnOnly = !hasRemovedTeamFigures(view);
  const anyRemoved = removedOwnOnly && rows.some((n) => n.person.removed);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Card Distribution Overview</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="min-w-0">
        {total === 0 ? (
          <p className="p-8 text-center text-sm text-gray-500" data-testid="distribution-empty">
            {emptyText}
          </p>
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
              <label htmlFor="distribution-search" className="sr-only">
                Search by name or ERP ID
              </label>
              <input
                id="distribution-search"
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search by name or ERP ID…"
                className="min-h-11 w-full min-w-0 rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary)]/20 sm:max-w-xs"
              />
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 flex-1 sm:flex-none"
                  disabled={!!search || tree.withChildren.length === 0}
                  onClick={() => setExpanded(new Set(tree.withChildren))}
                >
                  Expand all
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 flex-1 sm:flex-none"
                  disabled={!!search || expanded.size === 0}
                  onClick={() => setExpanded(new Set())}
                >
                  Collapse all
                </Button>
              </div>
            </div>
            {search && (
              <p className="text-sm text-gray-600" aria-live="polite" data-testid="distribution-search-count">
                {search.hits === 0
                  ? `No one matches “${query.trim()}”.`
                  : `${search.hits} ${search.hits === 1 ? 'person matches' : 'people match'} — their managers are shown too.`}
              </p>
            )}
            <div className="max-w-full overflow-x-auto rounded-lg border border-gray-200" data-testid="distribution-scroll">
              <table className="w-full border-collapse text-sm [--tree-indent:12px] sm:[--tree-indent:24px]" aria-label="Card Distribution Overview">
                <colgroup>
                  <col />
                  <col />
                </colgroup>
                {clubs.map((c) => (
                  <colgroup key={c.id} span={2} />
                ))}
                <thead className="bg-gray-50">
                  <tr className="border-b border-gray-200">
                    <th scope="col" rowSpan={2} className={`${thBase} ${stickyHead} text-left`}>
                      User
                    </th>
                    <th scope="col" rowSpan={2} className={`${thBase} border-r border-gray-200 text-left`}>
                      Role
                    </th>
                    {clubs.map((c) => (
                      <th key={c.id} scope="colgroup" colSpan={2} className={`${thBase} border-r border-gray-200 text-center`}>
                        {c.name}
                      </th>
                    ))}
                  </tr>
                  <tr className="border-b border-gray-200">
                    {clubs.map((c) => (
                      <React.Fragment key={c.id}>
                        <th scope="col" className={`${thBase} text-right`}>
                          Allocated
                        </th>
                        <th scope="col" className={`${thBase} border-r border-gray-200 text-right`}>
                          Redeemed
                        </th>
                      </React.Fragment>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((n) => {
                    const p = n.person;
                    const kids = hasVisibleChildren(n);
                    const open = kids && isOpen(p.id);
                    const role = p.isZonal ? p.levelName ?? 'Zonal admin' : p.levelName ?? p.levelCode;
                    return (
                      <tr key={p.id} data-testid={`distribution-row-${p.id}`} aria-level={n.depth + 1} className="border-b border-gray-100 hover:bg-gray-50">
                        <th scope="row" aria-level={n.depth + 1} className={`${stickyCell} px-2 py-1 text-left font-normal`}>
                          <div className="flex items-center gap-1" style={{ paddingLeft: `calc(var(--tree-indent, 24px) * ${n.depth})` }}>
                            {kids ? (
                              <button
                                type="button"
                                aria-expanded={open}
                                aria-label={`${open ? 'Hide' : 'Show'} team of ${p.name}`}
                                onClick={() => toggle(p.id)}
                                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded text-gray-600 hover:bg-gray-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-gray-400"
                              >
                                {open ? <ChevronDown className="h-4 w-4" aria-hidden /> : <ChevronRight className="h-4 w-4" aria-hidden />}
                              </button>
                            ) : (
                              <span className="inline-block w-11 shrink-0" aria-hidden />
                            )}
                            <div className="min-w-0">
                              <div className="break-words font-semibold text-gray-900 sm:whitespace-nowrap">
                                {p.name}
                                {p.removed && <span className="ml-1 text-xs font-medium text-red-700">(removed)</span>}
                                {!p.removed && !p.isActive && <span className="ml-1 text-xs font-medium text-amber-700">(inactive)</span>}
                                {n.inLoop && (
                                  <span className="ml-1 text-xs font-medium text-amber-700" title="This person's reporting line loops back on itself — fix it in the employee hierarchy.">
                                    (reporting loop)
                                  </span>
                                )}
                                {n.managerMissing && (
                                  <span className="ml-1 text-xs font-medium text-gray-500" title={p.reportingToName ? `Reports to ${p.reportingToName}` : undefined}>
                                    (manager not listed)
                                  </span>
                                )}
                              </div>
                              {p.employeeCode && <div className="whitespace-nowrap text-xs text-gray-500">{p.employeeCode}</div>}
                            </div>
                          </div>
                        </th>
                        <td className="border-r border-gray-200 px-3 py-2">
                          {role ? (
                            <span
                              data-zonal={p.isZonal ? 'true' : undefined}
                              className={`inline-block whitespace-nowrap rounded px-2 py-0.5 text-xs font-semibold ${
                                p.isZonal ? 'bg-blue-50 text-blue-800' : 'bg-gray-100 text-gray-700'
                              }`}
                              title={
                                p.isZonal
                                  ? `${p.levelName ?? 'Zonal admin'} — gives and takes back cards in their zone`
                                  : p.levelName && p.levelCode && p.levelName !== p.levelCode
                                    ? p.levelCode
                                    : undefined
                              }
                            >
                              {role}
                            </span>
                          ) : (
                            <span className="text-xs text-gray-400">—</span>
                          )}
                        </td>
                        {clubs.map((c) => {
                          const b = balanceOf(p, c.id);
                          return (
                            <React.Fragment key={c.id}>
                              <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap" data-testid={`alloc-${p.id}-${c.id}`}>
                                {fmt(b.received)}
                              </td>
                              <td
                                className="border-r border-gray-200 px-3 py-2 text-right tabular-nums whitespace-nowrap"
                                data-testid={`redeemed-${p.id}-${c.id}`}
                              >
                                {p.removed && removedOwnOnly ? (
                                  // Older server: no team figure for removed users — own redemptions only, marked.
                                  <>
                                    {fmt(b.selfRedeemed)}
                                    <span aria-hidden>*</span>
                                    <span className="sr-only"> (own redemptions only)</span>
                                  </>
                                ) : (
                                  fmt(b.selfRedeemed + b.teamRedeemed)
                                )}
                              </td>
                            </React.Fragment>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-gray-500" data-testid="distribution-legend">
              <strong className="font-medium text-gray-700">Allocated</strong> = cards that reached this person, including
              cards they passed on to their team. <strong className="font-medium text-gray-700">Redeemed</strong> = cards
              redeemed by this person or by anyone below them.
              {anyRemoved && <span data-testid="distribution-legend-removed"> * Removed users: their own redemptions only.</span>}
              {removedOwnOnly && (
                <span data-testid="distribution-legend-hidden-removed">
                  {' '}
                  Redeemed totals may include people who have been removed and are not shown here.
                </span>
              )}
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default CardDistributionTree;
