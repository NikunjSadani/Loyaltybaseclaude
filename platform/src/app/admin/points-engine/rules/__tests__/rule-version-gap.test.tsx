/// <reference types="vitest/globals" />
/**
 * Version hand-over (owner-approved 2026-12-10; replaces the 2026-11-26 VERSION_GAP confirm). Publishing a version that
 * starts LATER than a prior published version closes the prior the day before and KEEPS it published (it still pays its
 * own dates); a version starting on/before the prior's start replaces it; gap-making / mid-month / mid-quarter shapes
 * are refused by the server — and shown up front here.
 *
 *  - VG1: Edit as new version defaults Effective from to the 1st of the CURRENT IST month (never today, never the source's
 *         past start); an ENDED source defaults to the day after its end when that is later
 *  - VG1c: the latest version is the latest Effective from (not the highest version number)
 *  - VG1b: an ENDED older version: no "Edit as new version"; banner says it was superseded and points to the latest
 *  - VG2: the "Heads up" box shows the hand-over (kept / replaced / refused) as the date changes
 *  - VG3: publish is ONE call with no confirmGap; a server refusal is shown as-is
 *  - VG4: Duplicate keeps a live end date, clears an ended one
 *  - VG5: versionHandover pure table (close / replace / tail gap / mid-month / quarterly)
 *  - VG6: archiving a published later version says its dates will have NO rule and the earlier one is NOT reopened
 *  - VG7: the versions panel + the rules list show each version's window in plain words (archived → pays nothing)
 *  - VG8: a predicted refusal is a red alert box, Publish is disabled, and no "When you publish…" line is shown
 *  - VG9: right after a successful publish the versions list shows the predicted state (no waiting for the refetch);
 *         a failed refetch shows a visible note
 *  - VG10: a failed initial versions load says so and does not offer "Edit as new version"
 *  - VG11: a gap left after the latest earlier version's end is called out in the Heads up box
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
import {
  duplicateDraft, versionHandover, nextVersionStart, latestPublishedVersion, applyPublishedHandover, blankDraft,
} from '../_components/kit';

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

/** The 1st of the current IST month, computed independently of the helper under test. */
function istMonthFirst(at: number = Date.now()): string {
  const t = new Date(at + 330 * 60 * 1000);
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1)).toISOString().slice(0, 10);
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
  it('VG1: Edit as new version defaults Effective from to the 1st of the current IST month (not today, not the past source start)', async () => {
    const v1 = makeRow({ effectiveFrom: '2020-01-01' });
    listRules.mockResolvedValue({ success: true, data: [v1] });
    getRule.mockResolvedValue({ success: true, data: v1 });
    createRule.mockResolvedValue({ success: true, data: makeRow({ id: 'r2', version: 2, status: 'draft' }) });
    render(<RuleBuilder ruleId="r1" />);
    const before = istMonthFirst();
    fireEvent.click(await screen.findByRole('button', { name: /edit as new version/i }));
    await waitFor(() => expect(createRule).toHaveBeenCalledTimes(1));
    const after = istMonthFirst();
    const sent = createRule.mock.calls[0][0];
    expect([before, after]).toContain(sent.effectiveFrom); // tolerant of an IST month boundary mid-test
    expect(sent).toMatchObject({ ruleId: 'rule_x', effectiveTo: null });
    expect(sent.name).toBeUndefined();
  });

  it('VG1 (ended source): defaults to the later of the current month’s 1st and the day after the source ended', async () => {
    // Component: a source that ended over a year ago → the current month's 1st (the day after its end is earlier).
    const y = new Date().getUTCFullYear();
    const v1 = makeRow({ effectiveFrom: `${y - 3}-04-01`, effectiveTo: `${y - 2}-03-31` });
    listRules.mockResolvedValue({ success: true, data: [v1] });
    getRule.mockResolvedValue({ success: true, data: v1 });
    createRule.mockResolvedValue({ success: true, data: makeRow({ id: 'r2', version: 2, status: 'draft' }) });
    render(<RuleBuilder ruleId="r1" />);
    const before = istMonthFirst();
    fireEvent.click(await screen.findByRole('button', { name: /edit as new version/i }));
    await waitFor(() => expect(createRule).toHaveBeenCalledTimes(1));
    expect([before, istMonthFirst()]).toContain(createRule.mock.calls[0][0].effectiveFrom);
    expect(createRule.mock.calls[0][0].effectiveTo).toBeNull(); // the past end date is not carried over

    // Pure helper with an explicit "now" (no midnight race): mid-day IST on the 10th of the current month.
    const ref = new Date();
    const now = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 10, 6, 0, 0));
    const ym = now.toISOString().slice(0, 7);
    const first = `${ym}-01`;
    // ended on the 5th of this month → the 6th (later than the 1st — the source already paid the 1st–5th)
    expect(nextVersionStart({ effectiveFrom: '2000-01-01', effectiveTo: `${ym}-05` }, false, now)).toBe(`${ym}-06`);
    // ended long ago → the 1st of the current month
    expect(nextVersionStart({ effectiveFrom: '2000-01-01', effectiveTo: '2001-03-31' }, false, now)).toBe(first);
    // open-ended / still running → the 1st of the current month
    expect(nextVersionStart({ effectiveFrom: '2000-01-01', effectiveTo: null }, false, now)).toBe(first);
    const later = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 25)).toISOString().slice(0, 10);
    expect(nextVersionStart({ effectiveFrom: '2000-01-01', effectiveTo: later }, false, now)).toBe(first);
  });

  it('VG1c: the latest version is the one with the latest Effective from, not the highest version number', async () => {
    // v3 is a back-dated version (Oct) published after v2 (from Nov): v2 is the LATEST.
    const v2 = makeRow({ id: 'r2', version: 2, effectiveFrom: '2026-11-01' });
    const v3 = makeRow({ id: 'r3', version: 3, effectiveFrom: '2026-10-01', effectiveTo: '2026-10-31' });
    expect(latestPublishedVersion([v3, v2])?.id).toBe('r2');
    // tie on Effective from → highest version
    expect(latestPublishedVersion([v2, makeRow({ id: 'r4', version: 4, effectiveFrom: '2026-11-01' })])?.id).toBe('r4');
    // archived / draft rows never count
    expect(latestPublishedVersion([v2, makeRow({ id: 'r5', version: 5, status: 'archived', effectiveFrom: '2027-01-01' })])?.id).toBe('r2');

    listRules.mockResolvedValue({ success: true, data: [v3, v2] });
    getRule.mockResolvedValue({ success: true, data: v2 });
    const { unmount } = render(<RuleBuilder ruleId="r2" />);
    expect(await screen.findByRole('button', { name: /edit as new version/i })).toBeInTheDocument();
    unmount();
    getRule.mockResolvedValue({ success: true, data: v3 });
    render(<RuleBuilder ruleId="r3" />);
    expect(await screen.findByText(/open v2 and use “Edit as new version”/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /edit as new version/i })).not.toBeInTheDocument();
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
    expect(await screen.findByText(/This version starts 10 Dec 2026, in the middle of a month/)).toBeInTheDocument();
  });

  it('VG3: publish is a single call with no confirmation; a server refusal is shown as-is', async () => {
    // No refusal predicted here (the server is authoritative and may still refuse, e.g. after a concurrent change).
    const v2 = makeRow({ id: 'r2', version: 2, status: 'draft', effectiveFrom: '2026-12-01', effectiveTo: null });
    listRules.mockResolvedValue({ success: true, data: [makeRow(), v2] });
    getRule.mockResolvedValue({ success: true, data: v2 });
    publishRule.mockResolvedValueOnce({ success: false, status: 400, error: 'Not published. Version 1 runs from 1 Nov 2026 with no end date…' });
    const confirmSpy = vi.spyOn(window, 'confirm');
    render(<RuleBuilder ruleId="r2" />);
    await screen.findByTestId('rule-versions'); // siblings loaded
    fireEvent.click(screen.getByRole('button', { name: /^publish$/i }));
    const err = await screen.findByTestId('rule-publish-error');
    expect(err).toHaveAttribute('role', 'alert');
    expect(err).toHaveTextContent(/Not published\. Version 1 runs from 1 Nov 2026 with no end date/);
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
    // an ended source → starts the 1st of the CURRENT IST month, open-ended
    expect(ended).toMatchObject({ effectiveFrom: istMonthFirst(now.getTime()), effectiveTo: null });
  });

  it('VG4b: a blank draft defaults Effective from to the IST business date (not the UTC date)', () => {
    // 00:30 IST on the 1st of a month = 19:00 UTC on the last day of the previous month.
    const ref = new Date();
    const now = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 1, 0, 30) - 330 * 60 * 1000);
    expect(blankDraft(now).effectiveFrom).toBe(new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 1)).toISOString().slice(0, 10));
  });

  it('VG5: versionHandover / nextVersionStart pure cases', () => {
    const sib = (version: number, from: string, to: string | null, status: PointsRuleRow['status'] = 'published') =>
      ({ id: `s${version}`, version, status, effectiveFrom: from, effectiveTo: to });
    const h = (from: string, to: string | null, quarterly: boolean, ...s: ReturnType<typeof sib>[]) =>
      versionHandover({ id: 'd', effectiveFrom: from, effectiveTo: to, quarterly }, s);
    // later start → kept + closed
    expect(h('2026-12-01', null, false, sib(2, '2026-11-01', null)).notes[0]).toMatch(/version 2 stays published for 1 Nov 2026 – 30 Nov 2026/);
    // archived/draft siblings are ignored
    expect(h('2026-12-01', null, false, sib(2, '2026-11-01', null, 'archived'))).toEqual({ notes: [], refusals: [], actions: [], gaps: [] });
    // non-overlapping prior → nothing
    expect(h('2026-12-01', null, false, sib(2, '2026-11-01', '2026-11-30'))).toEqual({ notes: [], refusals: [], actions: [], gaps: [] });
    // tail gap → refused
    expect(h('2026-12-01', '2026-12-31', false, sib(2, '2026-11-01', null)).refusals[0]).toMatch(/1 Jan 2027 onwards would have no rule/);
    // coordinator case: 1 Oct – 15 Dec over v3 from 1 Dec → refused
    expect(h('2026-10-01', '2026-12-15', false, sib(3, '2026-12-01', null)).refusals).toHaveLength(1);
    // quarterly mid-quarter → refused, names the next quarter start
    expect(h('2026-11-01', null, true, sib(2, '2026-04-01', null)).refusals[0]).toMatch(/Start on 1 Jan 2027 \(or 1 Oct 2026\)/);
    // quarterly on a quarter start → kept
    expect(h('2026-10-01', null, true, sib(2, '2026-04-01', null)).notes[0]).toMatch(/1 Apr 2026 – 30 Sep 2026/);
    // predicted actions (used to update the list right after publish)
    expect(h('2026-12-01', null, false, sib(2, '2026-11-01', null)).actions).toEqual([{ id: 's2', kind: 'close', effectiveTo: '2026-11-30' }]);
    expect(h('2026-11-01', null, false, sib(2, '2026-11-01', null)).actions).toEqual([{ id: 's2', kind: 'archive', effectiveTo: '2026-11-01' }]);
    expect(h('2026-12-10', null, false, sib(2, '2026-11-01', null)).actions).toEqual([]); // refused → no action
    // nextVersionStart with an explicit "now" (the 10th of the month the 2026-12-10 hand-over happens in)
    const now = new Date('2026-12-10T06:00:00.000Z');
    expect(nextVersionStart({ effectiveFrom: '2026-11-01' }, false, now)).toBe('2026-12-01');
    expect(nextVersionStart({ effectiveFrom: '2026-04-01' }, true, now)).toBe('2026-10-01');
    expect(nextVersionStart({ effectiveFrom: '2027-03-01' }, false, now)).toBe('2027-03-01'); // never before the source's own start
    expect(nextVersionStart({ effectiveFrom: '2026-04-01', effectiveTo: '2026-11-15' }, true, now)).toBe('2026-11-16');
    // applyPublishedHandover: this version published, priors closed / archived
    const rows = [makeRow({ id: 'a', version: 1 }), makeRow({ id: 'b', version: 2, status: 'draft', effectiveFrom: '2026-12-01' })];
    const after = applyPublishedHandover(rows, { ...rows[1], status: 'published' }, [{ id: 'a', kind: 'close', effectiveTo: '2026-11-30' }]);
    expect(after.map((r) => [r.id, r.status, r.effectiveTo])).toEqual([['a', 'published', '2026-11-30'], ['b', 'published', null]]);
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

  it('VG7: the versions panel and the rules list show each version’s window in plain words (archived → pays nothing)', async () => {
    const v1 = makeRow({ id: 'r1', version: 1, status: 'archived', effectiveFrom: '2026-10-01', effectiveTo: '2026-10-01' });
    const v2 = makeRow({ id: 'r2', version: 2, effectiveFrom: '2026-11-01', effectiveTo: '2026-11-30' });
    const v3 = makeRow({ id: 'r3', version: 3, effectiveFrom: '2026-12-01' });
    listRules.mockResolvedValue({ success: true, data: [v3, v2, v1] });
    getRule.mockResolvedValue({ success: true, data: v3 });
    const { unmount } = render(<RuleBuilder ruleId="r3" />);
    const panel = await screen.findByTestId('rule-versions');
    expect(panel.textContent).toContain('1 Nov 2026 – 30 Nov 2026');
    expect(panel.textContent).toContain('from 1 Dec 2026');
    expect(panel.textContent).toContain('Archived — pays nothing');
    expect(panel.textContent).not.toContain('1 Oct 2026');
    unmount();

    render(<PointsRulesPage />);
    const cells = await screen.findAllByTestId('rule-window');
    expect(cells.map((c) => c.textContent)).toEqual(['from 1 Dec 2026', '1 Nov 2026 – 30 Nov 2026', 'Archived — pays nothing']);
    const phases = screen.getAllByTestId('rule-phase').map((c) => c.textContent);
    expect(phases[1]).toMatch(/· then v3/);
    expect(screen.getByTestId('rules-versions-caption')).toHaveTextContent(/counts are versions/);
    expect(screen.getByTestId('rules-versions-caption')).toHaveTextContent(
      /Ended = its end date has passed \(an earlier version keeps paying the dates it covered\)/,
    );
  });

  it('VG8: a predicted refusal is a red alert, Publish is disabled with the reason, and no “When you publish” line shows', async () => {
    const v1 = makeRow();
    const v2 = makeRow({ id: 'r2', version: 2, status: 'draft', effectiveFrom: '2026-12-10' });
    listRules.mockResolvedValue({ success: true, data: [v1, v2] });
    getRule.mockResolvedValue({ success: true, data: v2 });
    render(<RuleBuilder ruleId="r2" />);
    const alert = await screen.findByTestId('rule-publish-refusal');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent(/This version starts 10 Dec 2026, in the middle of a month/);
    const publish = screen.getByRole('button', { name: /^publish$/i });
    expect(publish).toBeDisabled();
    expect(publish.getAttribute('title')).toMatch(/Can't publish yet: This version starts 10 Dec 2026/);
    expect(screen.getByTestId('publish-blocked-reason')).toBeInTheDocument();
    expect(screen.queryByText(/When you publish/)).not.toBeInTheDocument();
    fireEvent.click(publish);
    expect(publishRule).not.toHaveBeenCalled();
    // Fix the date → refusal gone, Publish enabled after saving (dirty blocks it until then), hand-over shown in a status box.
    fireEvent.change(screen.getByDisplayValue('2026-12-10'), { target: { value: '2026-12-01' } });
    await waitFor(() => expect(screen.queryByTestId('rule-publish-refusal')).not.toBeInTheDocument());
    expect(screen.getByText(/When you publish, version 1 stays published/).closest('[role="status"]')).not.toBeNull();
  });

  it('VG9: right after publishing, the versions list shows the predicted state before the refetch; a failed refetch is called out', async () => {
    const v1 = makeRow();
    const v2 = makeRow({ id: 'r2', version: 2, status: 'draft', effectiveFrom: '2026-12-01' });
    listRules.mockResolvedValueOnce({ success: true, data: [v1, v2] });
    let failRefetch: (e: unknown) => void = () => undefined;
    listRules.mockImplementationOnce(() => new Promise((_res, rej) => { failRefetch = rej; }));
    getRule.mockResolvedValue({ success: true, data: v2 });
    publishRule.mockResolvedValue({ success: true, data: { ...v2, status: 'published' } });
    render(<RuleBuilder ruleId="r2" />);
    await screen.findByTestId('rule-versions');
    fireEvent.click(screen.getByRole('button', { name: /^publish$/i }));
    // the refetch is still pending — the list already shows v1 closed to 30 Nov and v2 from 1 Dec
    await waitFor(() => expect(screen.getByTestId('rule-versions').textContent).toContain('1 Nov 2026 – 30 Nov 2026'));
    expect(screen.getByTestId('rule-versions').textContent).toContain('from 1 Dec 2026');
    expect(listRules).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('rule-versions-refresh-error')).not.toBeInTheDocument();
    failRefetch(new Error('network'));
    expect(await screen.findByTestId('rule-versions-refresh-error')).toHaveTextContent(
      /Couldn’t refresh the versions list — reload to see the latest/,
    );
  });

  it('VG9b: a refetch that answers success:false is also called out', async () => {
    const v1 = makeRow();
    const v2 = makeRow({ id: 'r2', version: 2, status: 'draft', effectiveFrom: '2026-12-01' });
    listRules.mockResolvedValueOnce({ success: true, data: [v1, v2] });
    listRules.mockResolvedValueOnce({ success: false, error: 'boom' });
    getRule.mockResolvedValue({ success: true, data: v2 });
    publishRule.mockResolvedValue({ success: true, data: { ...v2, status: 'published' } });
    render(<RuleBuilder ruleId="r2" />);
    await screen.findByTestId('rule-versions');
    fireEvent.click(screen.getByRole('button', { name: /^publish$/i }));
    expect(await screen.findByTestId('rule-versions-refresh-error')).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('rule-versions').textContent).toContain('1 Nov 2026 – 30 Nov 2026');
  });

  it('VG10: a failed initial versions load is shown and Edit as new version is not offered', async () => {
    const v1 = makeRow();
    listRules.mockResolvedValue({ success: false, error: 'boom' });
    getRule.mockResolvedValue({ success: true, data: v1 });
    render(<RuleBuilder ruleId="r1" />);
    expect(await screen.findByTestId('rule-versions-load-error')).toHaveTextContent(
      /Couldn't load this rule's other versions — the preview is unavailable/,
    );
    expect(screen.queryByRole('button', { name: /edit as new version/i })).not.toBeInTheDocument();
  });

  it('VG11: days left uncovered after the latest earlier version ends are called out in the Heads up box', async () => {
    const v1 = makeRow({ effectiveFrom: '2020-01-01', effectiveTo: '2020-06-30' });
    const v2 = makeRow({ id: 'r2', version: 2, status: 'draft', effectiveFrom: '2020-09-01' });
    listRules.mockResolvedValue({ success: true, data: [v1, v2] });
    getRule.mockResolvedValue({ success: true, data: v2 });
    render(<RuleBuilder ruleId="r2" />);
    expect(
      await screen.findByText(/Version 1 ends 30 Jun 2020 and this version starts 1 Sep 2020 — 1 Jul 2020 – 31 Aug 2020 will have NO rule/),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('2020-09-01'), { target: { value: '2020-07-01' } });
    await waitFor(() => expect(screen.queryByText(/will have NO rule/)).not.toBeInTheDocument());
  });
});
