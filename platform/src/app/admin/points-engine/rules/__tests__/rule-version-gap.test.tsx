/// <reference types="vitest/globals" />
/**
 * Version hand-over (owner-approved 2026-12-10; replaces the 2026-11-26 VERSION_GAP confirm). Publishing a version that
 * starts LATER than a prior published version closes the prior the day before and KEEPS it published (it still pays its
 * own dates); a version starting on/before the prior's start replaces it; gap-making / mid-month / mid-quarter shapes
 * are refused by the server — and shown up front here.
 *
 *  - VG1: Edit as new version defaults Effective from to NEXT month's 1st (never today, never the source's past start)
 *  - VG1b: an ENDED older version: no "Edit as new version"; banner says it was superseded and points to the latest
 *  - VG2: the "Heads up" box shows the hand-over (kept / replaced / refused) as the date changes
 *  - VG3: publish is ONE call with no confirmGap; a server refusal is shown as-is
 *  - VG4: Duplicate keeps a live end date, clears an ended one
 *  - VG5: versionHandover pure table (close / replace / tail gap / mid-month / quarterly)
 *  - VG6: archiving a published later version says its dates will have NO rule and the earlier one is NOT reopened
 *  - VG7: the versions panel + the rules list show each version's window in plain words
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { PointsRuleRow } from '@/lib/points-engine/types';

const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }), useParams: () => ({ id: 'r2' }) }));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock('@/lib/admin-session', () => ({ useAdminSession: () => ({ role: 'CLIENT_ADMIN' }) }));
vi.mock('@/lib/points-engine/api', () => ({
  listRules: vi.fn(),
  getRule: vi.fn(),
  createRule: vi.fn(),
  updateRule: vi.fn(),
  publishRule: vi.fn(),
  archiveRule: vi.fn(),
  renameRule: vi.fn(),
  simulate: vi.fn(),
}));

import * as api from '@/lib/points-engine/api';
import { RuleBuilder } from '../_components/RuleBuilder';
import PointsRulesPage from '../page';
import { duplicateDraft, versionHandover, nextVersionStart } from '../_components/kit';

const listRules = vi.mocked(api.listRules);
const getRule = vi.mocked(api.getRule);
const createRule = vi.mocked(api.createRule);
const publishRule = vi.mocked(api.publishRule);
const archiveRule = vi.mocked(api.archiveRule);

function makeRow(over: Partial<PointsRuleRow> = {}): PointsRuleRow {
  return {
    id: 'r1', ruleId: 'rule_x', name: 'Unnati – ADHO 2.5%', clientId: 'bajaj', version: 1, status: 'published',
    effectiveFrom: '2026-11-01', effectiveTo: null, evaluationBasis: 'PERIOD_AGGREGATE',
    attachsTo: { scope: 'program_kpi', program: 'UNNATI', programCategory: null, kpiCode: 'ADHO' },
    output: { awardType: 'POINTS', fieldId: 'cf' }, rounding: { mode: 'half_up', scale: 0 },
    inputs: [{ ref: 'value', kpiCode: 'ADHO', type: 'number', nullAs: 'reject' }],
    pipeline: [{ type: 'rate', id: 'n1', measure: { var: 'value' }, rate: 2.5 }],
    kpiCode: 'ADHO', program: 'UNNATI', programCategory: null, createdAt: '2026-11-01', updatedAt: '2026-11-01',
    ...over,
  };
}

/** The 1st of next month (IST), computed independently of the helper under test. */
function nextMonthFirst(): string {
  const t = new Date(Date.now() + 330 * 60 * 1000);
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ success: true, data: [] }) })));
  vi.mocked(api.simulate).mockResolvedValue({ success: true, data: { valid: true, errors: [] } });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Version hand-over', () => {
  it('VG1: Edit as new version defaults Effective from to next month’s 1st (not today, not the past source start)', async () => {
    const v1 = makeRow({ effectiveFrom: '2020-01-01' });
    listRules.mockResolvedValue({ success: true, data: [v1] });
    getRule.mockResolvedValue({ success: true, data: v1 });
    createRule.mockResolvedValue({ success: true, data: makeRow({ id: 'r2', version: 2, status: 'draft' }) });
    render(<RuleBuilder ruleId="r1" />);
    fireEvent.click(await screen.findByRole('button', { name: /edit as new version/i }));
    await waitFor(() => expect(createRule).toHaveBeenCalledTimes(1));
    expect(createRule.mock.calls[0][0]).toMatchObject({ ruleId: 'rule_x', effectiveFrom: nextMonthFirst(), effectiveTo: null });
    expect(createRule.mock.calls[0][0].name).toBeUndefined();
  });

  it('VG1b: an ended older version offers no Edit as new version and says which version took over', async () => {
    const v2 = makeRow({ id: 'r2', version: 2, effectiveFrom: '2020-11-01', effectiveTo: '2020-11-30' });
    const v3 = makeRow({ id: 'r3', version: 3, effectiveFrom: '2020-12-01' });
    listRules.mockResolvedValue({ success: true, data: [v3, v2] });
    getRule.mockResolvedValue({ success: true, data: v2 });
    render(<RuleBuilder ruleId="r2" />);
    expect(await screen.findByText(/Ended — superseded by v3 from 1 Dec 2020\. This version still applies to 1 Nov 2020 – 30 Nov 2020/)).toBeInTheDocument();
    expect(screen.getByText(/open v3 and use “Edit as new version”/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /edit as new version/i })).not.toBeInTheDocument();
  });

  it('VG2: the Heads up box shows the hand-over as the start date changes', async () => {
    const v1 = makeRow();
    const v2 = makeRow({ id: 'r2', version: 2, status: 'draft', effectiveFrom: '2026-12-01' });
    listRules.mockResolvedValue({ success: true, data: [v1, v2] });
    getRule.mockResolvedValue({ success: true, data: v2 });
    render(<RuleBuilder ruleId="r2" />);
    expect(
      await screen.findByText(/version 1 stays published for 1 Nov 2026 – 30 Nov 2026 \(it keeps paying those dates, e\.g\. a recompute\) and this version applies from 1 Dec 2026/),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('2026-12-01'), { target: { value: '2026-11-01' } });
    expect(await screen.findByText(/this version replaces version 1 \(from 1 Nov 2026\) entirely — version 1 will be archived/)).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('2026-11-01'), { target: { value: '2026-12-10' } });
    expect(await screen.findByText(/Publishing will be refused: This version starts 10 Dec 2026, in the middle of a month/)).toBeInTheDocument();
  });

  it('VG3: publish is a single call with no confirmation; a server refusal is shown as-is', async () => {
    const v2 = makeRow({ id: 'r2', version: 2, status: 'draft', effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' });
    listRules.mockResolvedValue({ success: true, data: [makeRow(), v2] });
    getRule.mockResolvedValue({ success: true, data: v2 });
    publishRule.mockResolvedValueOnce({ success: false, status: 400, error: 'Not published. Version 1 runs from 1 Nov 2026 with no end date…' });
    const confirmSpy = vi.spyOn(window, 'confirm');
    render(<RuleBuilder ruleId="r2" />);
    fireEvent.click(await screen.findByRole('button', { name: /^publish$/i }));
    expect(await screen.findByText(/Not published\. Version 1 runs from 1 Nov 2026 with no end date/)).toBeInTheDocument();
    expect(publishRule).toHaveBeenCalledTimes(1);
    expect(publishRule.mock.calls[0]).toEqual(['r2']);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('VG4: Duplicate keeps a live end date and clears an ended one', () => {
    const now = new Date();
    const y = now.getUTCFullYear();
    const live = duplicateDraft(makeRow({ effectiveFrom: `${y - 1}-04-01`, effectiveTo: `${y + 1}-03-31` }), now);
    expect(live).toMatchObject({ effectiveFrom: `${y - 1}-04-01`, effectiveTo: `${y + 1}-03-31` });
    const ended = duplicateDraft(makeRow({ effectiveFrom: `${y - 2}-04-01`, effectiveTo: `${y - 1}-03-31` }), now);
    expect(ended).toMatchObject({ effectiveFrom: `${y - 2}-04-01`, effectiveTo: null });
  });

  it('VG5: versionHandover / nextVersionStart pure cases', () => {
    const sib = (version: number, from: string, to: string | null, status: PointsRuleRow['status'] = 'published') =>
      ({ id: `s${version}`, version, status, effectiveFrom: from, effectiveTo: to });
    const h = (from: string, to: string | null, quarterly: boolean, ...s: ReturnType<typeof sib>[]) =>
      versionHandover({ id: 'd', effectiveFrom: from, effectiveTo: to, quarterly }, s);
    // later start → kept + closed
    expect(h('2026-12-01', null, false, sib(2, '2026-11-01', null)).notes[0]).toMatch(/version 2 stays published for 1 Nov 2026 – 30 Nov 2026/);
    // archived/draft siblings are ignored
    expect(h('2026-12-01', null, false, sib(2, '2026-11-01', null, 'archived'))).toEqual({ notes: [], refusals: [] });
    // non-overlapping prior → nothing
    expect(h('2026-12-01', null, false, sib(2, '2026-11-01', '2026-11-30'))).toEqual({ notes: [], refusals: [] });
    // tail gap → refused
    expect(h('2026-12-01', '2026-12-31', false, sib(2, '2026-11-01', null)).refusals[0]).toMatch(/1 Jan 2027 onwards would have no rule/);
    // coordinator case: 1 Oct – 15 Dec over v3 from 1 Dec → refused
    expect(h('2026-10-01', '2026-12-15', false, sib(3, '2026-12-01', null)).refusals).toHaveLength(1);
    // quarterly mid-quarter → refused, names the next quarter start
    expect(h('2026-11-01', null, true, sib(2, '2026-04-01', null)).refusals[0]).toMatch(/Start on 1 Jan 2027 \(or 1 Oct 2026\)/);
    // quarterly on a quarter start → kept
    expect(h('2026-10-01', null, true, sib(2, '2026-04-01', null)).notes[0]).toMatch(/1 Apr 2026 – 30 Sep 2026/);
    // nextVersionStart with an explicit "now"
    const now = new Date('2026-12-10T06:00:00.000Z');
    expect(nextVersionStart('2026-11-01', false, now)).toBe('2027-01-01');
    expect(nextVersionStart('2026-04-01', true, now)).toBe('2027-01-01');
    expect(nextVersionStart('2027-03-01', false, now)).toBe('2027-03-01'); // never before the source's own start
  });

  it('VG6: archiving a later published version says its dates will have no rule and the earlier one is NOT reopened', async () => {
    const v2 = makeRow({ id: 'r2', version: 2, effectiveFrom: '2026-11-01', effectiveTo: '2026-11-30' });
    const v3 = makeRow({ id: 'r3', version: 3, effectiveFrom: '2026-12-01' });
    listRules.mockResolvedValue({ success: true, data: [v3, v2] });
    getRule.mockResolvedValue({ success: true, data: v3 });
    archiveRule.mockResolvedValue({ success: true, data: { ...v3, status: 'archived' } });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<RuleBuilder ruleId="r3" />);
    await screen.findByTestId('rule-versions'); // siblings loaded
    fireEvent.click(screen.getByRole('button', { name: /archive/i }));
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    const msg = String(confirmSpy.mock.calls[0][0]);
    expect(msg).toContain('Archive version 3 (from 1 Dec 2026)? 1 Dec 2026 onwards will then have NO rule');
    expect(msg).toContain('Version 2 is NOT reopened (it stays ending 30 Nov 2026).');
    expect(archiveRule).not.toHaveBeenCalled();
  });

  it('VG7: the versions panel and the rules list show each version’s window in plain words', async () => {
    const v2 = makeRow({ id: 'r2', version: 2, effectiveFrom: '2026-11-01', effectiveTo: '2026-11-30' });
    const v3 = makeRow({ id: 'r3', version: 3, effectiveFrom: '2026-12-01' });
    listRules.mockResolvedValue({ success: true, data: [v3, v2] });
    getRule.mockResolvedValue({ success: true, data: v3 });
    const { unmount } = render(<RuleBuilder ruleId="r3" />);
    const panel = await screen.findByTestId('rule-versions');
    expect(panel.textContent).toContain('1 Nov 2026 – 30 Nov 2026');
    expect(panel.textContent).toContain('from 1 Dec 2026');
    unmount();

    render(<PointsRulesPage />);
    const cells = await screen.findAllByTestId('rule-window');
    expect(cells.map((c) => c.textContent)).toEqual(['from 1 Dec 2026', '1 Nov 2026 – 30 Nov 2026']);
    const phases = screen.getAllByTestId('rule-phase').map((c) => c.textContent);
    expect(phases[1]).toMatch(/· then v3/);
    expect(screen.getByTestId('rules-versions-caption')).toHaveTextContent(/counts are versions/);
  });
});
