/// <reference types="vitest/globals" />
/**
 * /scratch/approvals (WP-B1): HO sees the queue with the "Not in list" flag; approve sends the real outcome back
 * (message sent / waiting / NOT sent loudly) and updates the row IN PLACE (no list reload, paging kept); a 409 refreshes
 * that one row; reject requires a remark before any call; MIS / SALES see a plain note and no buttons; the Excel
 * download hits export.xlsx; the upload preview lists the refused rows (capped, counts complete), blank decisions are
 * neutral, Apply sends the SAME file + fileSha256 + previewId exactly once; the full "not applied" list is a server
 * file; stale list replies are dropped; "Show more" never duplicates a row; status tabs are real tabs with arrow keys.
 * Run: npx vitest run src/app/scratch/approvals/__tests__/approvals-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/scratch/approvals',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
const downloads: { blob: Blob; name: string }[] = [];
vi.mock('@/lib/download', () => ({ downloadBlob: (blob: Blob, name: string) => downloads.push({ blob, name }) }));

import Page from '../page';
import { ScratchMeContext, type ScratchMe } from '@/lib/scratch/me';
import type { ApprovalRow } from '@/lib/scratch/approvals';
import { notePageIdentityChanged, __resetPageIdentityForTests } from '@/lib/page-identity';

const campaign = { id: 'camp1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'ENDED' as const, live: false, closedReason: 'Campaign ended.', clubs: [{ id: 'club1', name: 'Gold', sortOrder: 1 }] };
const meOf = (over: Partial<ScratchMe>): ScratchMe =>
  ({
    role: 'CLIENT_ADMIN', kind: 'HO', readOnly: false, seesAmounts: true, canExport: true, sales: null, campaigns: [campaign],
    nav: { dashboard: true, allocate: true, redeem: false, transactions: true, setup: false, unclaimed: true, reports: true, approvals: true, cardHistory: true },
    ...over,
  }) as ScratchMe;

const row = (over: Partial<ApprovalRow> = {}): ApprovalRow => ({
  cardId: 'c1', cardNumber: 'PL-AAAA2222', slot: 1, cardCount: 2, redemptionId: 'r1', ref: 'SC-DIW-000001', redeemedAt: '2026-12-01T05:00:00.000Z',
  outletCode: '1001', outletName: 'Sharma Stores', inList: false, notInList: true, rep: { name: 'Asha', employeeCode: 'E1', removed: false },
  club: { id: 'club1', name: 'Gold' }, amountPaise: 5000, revealed: false, outletProgress: 'LINK_SENT', upiCaptured: false,
  approvalStatus: 'PENDING', approvalRemark: null, decidedAt: null, decidedBy: null, payoutStatus: 'NONE', approvedMessage: null,
  ...over,
});
const SUMMARY = { pending: { cards: 2, amountPaise: 15000 }, approved: { cards: 0, amountPaise: 0 }, rejected: { cards: 0, amountPaise: 0 }, pendingNotInList: 1 };
const page = (items: ApprovalRow[], extra: { nextCursor?: string | null; total?: number; summary?: unknown } = {}) => ({
  campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' },
  summary: 'summary' in extra ? extra.summary : SUMMARY,
  total: extra.total ?? items.length, items, nextCursor: extra.nextCursor ?? null,
});

const json = (data: unknown, ok = true, status = 200) => ({ ok, status, headers: new Headers(), json: async () => (ok ? { success: true, data } : { success: false, error: data }) });
const fileReply = (name: string) => ({ ok: true, status: 200, headers: new Headers({ 'content-disposition': `attachment; filename="${name}"` }), blob: async () => new Blob(['x']) });
let fetchMock: ReturnType<typeof vi.fn>;
const listCalls = () => fetchMock.mock.calls.filter((c) => /\/approvals\?/.test(String(c[0])));

const mount = (me: ScratchMe) =>
  render(
    <ScratchMeContext.Provider value={{ status: 'ready', me, retry: () => undefined } as never}>
      <Page />
    </ScratchMeContext.Provider>,
  );

beforeEach(() => {
  downloads.length = 0;
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); __resetPageIdentityForTests(); });

const preview = {
  campaign: { id: 'camp1', code: 'DIW', name: 'Diwali' }, previewId: 'pv1', fileName: 'filled.xlsx', fileSha256: 'a'.repeat(64), rowsInFile: 4, blankRows: 0,
  counts: { approve: 1, reject: 1, alreadyDone: 0, refused: 1, noDecision: 1 }, totals: { approvePaise: 5000, rejectPaise: 7000 },
  toApply: [], toApplyTruncated: false,
  skipped: [{ rowNumber: 4, cardNumber: 'PL-NOPE', ref: 'SC-1', decision: 'APPROVED', kind: 'REFUSED', reason: 'Card PL-NOPE is not a card of this campaign.' }],
  skippedTotal: 1, skippedTruncated: false,
  noDecision: [{ rowNumber: 5, cardNumber: 'PL-ZZ' }], noDecisionTotal: 1, noDecisionTruncated: false,
};
const confirmResult = {
  importId: 'i1', rowsInFile: 4, approved: 1, rejected: 1, approvedPaise: 5000, rejectedPaise: 7000,
  skipped: preview.skipped, skippedTotal: 1, skippedTruncated: false, noDecision: preview.noDecision, noDecisionTotal: 1, noDecisionTruncated: false,
  parts: [{ part: 1, redemptions: 2, rows: 2, applied: 2, messagesQueued: 0, ok: true, error: null }], partsFailed: 0, partsNote: null,
  messagesQueued: 0, messageNote: 'No outlet message is due yet.',
};

describe('/scratch/approvals', () => {
  it('HO: lists pending cards with the "Not in list" flag and totals, even after the campaign closed', async () => {
    fetchMock.mockResolvedValue(json(page([row()])));
    mount(meOf({}));
    expect(await screen.findByTestId('card-PL-AAAA2222')).toBeInTheDocument();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/campaigns/camp1/approvals?status=PENDING&limit=50');
    const card = screen.getByTestId('card-PL-AAAA2222');
    expect(within(card).getByText(/Not in list — check before approving/)).toBeInTheDocument();
    expect(within(card).getByText('₹50.00')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Approve PL-AAAA2222' })).toBeEnabled();
    expect(screen.getByLabelText('Approval totals')).toHaveTextContent(/Not in list \(awaiting\)1 card(?!s)/);
  });

  it('approve: the real outcome; the row leaves "awaiting" IN PLACE (no reload), its sibling gets the message state, tiles move', async () => {
    const sibling = row({ cardId: 'c2', cardNumber: 'PL-BBBB3333', slot: 2 });
    fetchMock.mockResolvedValueOnce(json(page([row(), sibling], { total: 2 })));
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve PL-AAAA2222' }));
    fireEvent.change(screen.getByLabelText('Remark'), { target: { value: 'Checked in SAP' } });
    fetchMock.mockResolvedValueOnce(
      json({
        card: row({ approvalStatus: 'APPROVED', approvedMessage: { status: 'QUEUED', error: null, createdAt: '', sentAt: null } }),
        message: { state: 'WAITING', text: 'The outlet gets one "approved" message once every card of SC-DIW-000001 is decided — 1 card still waiting.', outcomes: [] },
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Approve card' }));
    expect(await screen.findByText(/Card PL-AAAA2222 approved\. The outlet gets one/)).toBeInTheDocument();
    const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/approve'))!;
    expect(call[0]).toBe('/api/scratch/cards/c1/approve');
    expect(JSON.parse(call[1].body)).toEqual({ redemptionId: 'r1', remark: 'Checked in SAP' });
    await waitFor(() => expect(screen.queryByTestId('card-PL-AAAA2222')).not.toBeInTheDocument());
    expect(within(screen.getByTestId('card-PL-BBBB3333')).getByText(/Approved message queued/)).toBeInTheDocument();
    expect(listCalls()).toHaveLength(1); // no reload — paging kept
    expect(screen.getByText(/^1 card · showing 1$/)).toBeInTheDocument();
    expect(screen.getByLabelText('Approval totals')).toHaveTextContent(/Approved1 card₹50.00/);
    expect(screen.getByLabelText('Approval totals')).toHaveTextContent(/Not in list \(awaiting\)0 cards/);
  });

  it('approve: a message that did not go out is a red alert with the reason (said once)', async () => {
    fetchMock.mockResolvedValueOnce(json(page([row()])));
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve PL-AAAA2222' }));
    fetchMock.mockResolvedValueOnce(
      json({ card: row({ approvalStatus: 'APPROVED' }), message: { state: 'FAILED', text: 'The "approved" WhatsApp (₹50.00 for 1 card) did not go out. Reason: template not set', outcomes: [] } }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Approve card' }));
    const alert = await screen.findByText(/did not go out\. Reason: template not set/);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
  });

  it('reject: refuses an empty remark without calling the server; a 409 CLOSES the dialog, refreshes just that row and shows the other decision loudly', async () => {
    fetchMock.mockResolvedValueOnce(json(page([row()])));
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: 'Reject PL-AAAA2222' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reject card' }));
    expect(await screen.findByText(/a rejection needs a remark/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('Remark'), { target: { value: 'not our outlet' } });
    fetchMock.mockResolvedValueOnce(json({ message: 'Card PL-AAAA2222 was already approved by Head Office — a decision can’t be changed.' }, false, 409));
    fetchMock.mockResolvedValueOnce(json(page([row({ approvalStatus: 'APPROVED', decidedBy: 'Head Office', approvalRemark: 'checked' })])));
    fireEvent.click(screen.getByRole('button', { name: 'Reject card' }));
    // The dialog closes — Approve / Reject can't be pressed again on a card that is already decided.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reject card' })).not.toBeInTheDocument());
    expect(screen.queryByLabelText('Remark')).not.toBeInTheDocument();
    const alert = await screen.findByText(/It is now: Approved by Head Office — “checked”/);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    // Never claims "someone else" — the server's own reason is shown (audit 2026-12-04, M2).
    expect(alert).toHaveTextContent(/Your decision for card PL-AAAA2222 was NOT saved: Card PL-AAAA2222 was already approved by Head Office/);
    expect(alert).not.toHaveTextContent(/someone else/);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ redemptionId: 'r1', remark: 'not our outlet' });
    await waitFor(() => expect(fetchMock.mock.calls[2][0]).toBe('/api/scratch/campaigns/camp1/approvals?status=ALL&q=PL-AAAA2222&limit=50'));
    await waitFor(() => expect(screen.queryByTestId('card-PL-AAAA2222')).not.toBeInTheDocument()); // left the "awaiting" tab
  });

  it('identity 409 (another sign-in) → no conflict handling: the dialog stays, no row refresh, no "NOT saved" alert of its own', async () => {
    fetchMock.mockResolvedValueOnce(json(page([row()])));
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve PL-AAAA2222' }));
    fetchMock.mockImplementationOnce(async () => {
      notePageIdentityChanged(); // what the global fetch patch does on a 409 carrying x-session-identity: changed
      return json({ message: 'This page belongs to a different sign-in. Reload the page to continue.' }, false, 409);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Approve card' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(2); // no re-read of the row
    expect(screen.getByRole('button', { name: 'Approve card' })).toBeInTheDocument();
    expect(screen.queryByText(/was NOT saved/)).toBeNull();
  });

  it('a 409 whose fresh copy cannot be loaded still closes the dialog and says so loudly (with the server reason)', async () => {
    fetchMock.mockResolvedValueOnce(json(page([row()])));
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve PL-AAAA2222' }));
    fetchMock.mockResolvedValueOnce(json({ message: 'Card PL-AAAA2222 was already rejected.' }, false, 409));
    fetchMock.mockResolvedValueOnce(json({ message: 'Server busy' }, false, 503));
    fireEvent.click(screen.getByRole('button', { name: 'Approve card' }));
    const alert = await screen.findByText(/Its current state couldn't be loaded/);
    expect(alert).toHaveTextContent(/Your decision for card PL-AAAA2222 was NOT saved: Card PL-AAAA2222 was already rejected\./);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve card' })).not.toBeInTheDocument();
  });

  it('a 409 that is NOT "already decided" (card never given to an outlet) shows the server reason, never "someone else"', async () => {
    fetchMock.mockResolvedValueOnce(json(page([row()])));
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve PL-AAAA2222' }));
    fetchMock.mockResolvedValueOnce(json({ message: 'Card PL-AAAA2222 has not been given to an outlet yet — only cards sent to an outlet can be approved or rejected.' }, false, 409));
    fetchMock.mockResolvedValueOnce(json(page([row()])));
    fireEvent.click(screen.getByRole('button', { name: 'Approve card' }));
    const alert = await screen.findByText(/has not been given to an outlet yet/);
    expect(alert).toHaveTextContent(/Your decision for card PL-AAAA2222 was NOT saved/);
    expect(alert).not.toHaveTextContent(/someone else/);
    expect(screen.queryByRole('button', { name: 'Approve card' })).not.toBeInTheDocument();
  });

  it('phones: status tabs are at least 44 px tall (min-h-11 below the sm breakpoint)', async () => {
    fetchMock.mockResolvedValue(json(page([])));
    mount(meOf({}));
    await screen.findByText(/No card is waiting for approval/);
    for (const tab of screen.getAllByRole('tab')) expect(tab.className).toMatch(/(^|\s)min-h-11(\s|$)/);
  });

  it('phones: filter fields can shrink (min-w-0 on the grid items and the selects) so a long club name never widens the page', async () => {
    fetchMock.mockResolvedValue(json(page([])));
    mount(meOf({}));
    await screen.findByText(/No card is waiting for approval/);
    for (const name of ['Outlet list', 'Club']) {
      const select = screen.getByLabelText(name);
      expect(select.className).toMatch(/(^|\s)min-w-0(\s|$)/);
      expect(select.closest('label')!.className).toMatch(/(^|\s)min-w-0(\s|$)/);
    }
  });

  it('bulk upload control: visible focus ring on the wrapping label; visibly disabled while the file is read; text says applied filters', async () => {
    fetchMock.mockResolvedValueOnce(json(page([])));
    mount(meOf({}));
    await screen.findByText(/No card is waiting for approval/);
    expect(screen.getByText(/filters last applied below/)).toBeInTheDocument();
    const input = screen.getByLabelText('Upload filled Excel');
    expect(input.closest('label')!.className).toMatch(/focus-within:ring-2/);
    let resolve!: (v: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    fireEvent.change(input, { target: { files: [new File(['b'], 'f.xlsx')] } });
    await waitFor(() => expect(screen.getByTestId('approvals-upload-button')).toHaveTextContent('Reading the file…'));
    expect(screen.getByTestId('approvals-upload-button').className).toMatch(/cursor-not-allowed/);
    expect(input).toBeDisabled();
    resolve(json(preview));
    await screen.findByTestId('approvals-preview');
  });

  it.each([
    ['SENT_UNTRACKED', /delivery is not tracked for this message \(delivery reports are off\), so it will not show as delivered here\./],
    ['SENT', /delivery shows on this page when the report arrives\./],
    [null, /delivery shows on this page if delivery reports are switched on\./],
  ])('approve: the "delivery shows when the report arrives" promise matches the card’s tracking (%s)', async (status, expected) => {
    fetchMock.mockResolvedValueOnce(json(page([row()])));
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve PL-AAAA2222' }));
    fetchMock.mockResolvedValueOnce(
      json({
        card: row({ approvalStatus: 'APPROVED', approvedMessage: status ? ({ status, error: null, createdAt: '', sentAt: '' } as ApprovalRow['approvedMessage']) : null }),
        message: { state: 'SENT', text: '"Approved" WhatsApp handed to the provider for the outlet (₹50.00 for 1 card) — delivery shows on this page when the report arrives.', outcomes: [] },
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Approve card' }));
    const msg = await screen.findByText(/Card PL-AAAA2222 approved\. "Approved" WhatsApp handed to the provider/);
    expect(msg).toHaveTextContent(expected);
    if (status !== 'SENT') expect(msg).not.toHaveTextContent(/when the report arrives/);
  });

  it('approve with no remark still names the redemption the row shows', async () => {
    fetchMock.mockResolvedValueOnce(json(page([row({ redemptionId: 'r-shown' })])));
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve PL-AAAA2222' }));
    fetchMock.mockResolvedValueOnce(json({ card: row({ redemptionId: 'r-shown', approvalStatus: 'APPROVED' }), message: { state: 'WAITING', text: 'waiting', outcomes: [] } }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve card' }));
    await screen.findByText(/Card PL-AAAA2222 approved/);
    const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/approve'))!;
    expect(JSON.parse(call[1].body)).toEqual({ redemptionId: 'r-shown' });
  });

  it.each(['Approve', 'Reject'] as const)('%s: a 409 "re-issued after a delete" is shown loudly and the WHOLE list reloads', async (verb) => {
    fetchMock.mockResolvedValueOnce(json(page([row()])));
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: `${verb} PL-AAAA2222` }));
    if (verb === 'Reject') fireEvent.change(screen.getByLabelText('Remark'), { target: { value: 'not our outlet' } });
    fetchMock.mockResolvedValueOnce(json({ message: 'This card was re-issued after a delete — reload approvals.' }, false, 409));
    fetchMock.mockResolvedValueOnce(json(page([row({ redemptionId: 'r9', ref: 'SC-DIW-000009' })])));
    fireEvent.click(screen.getByRole('button', { name: `${verb} card` }));
    const alert = await screen.findByText(/This card was re-issued after a delete — reload approvals\./);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    expect(alert).toHaveTextContent(/Your decision for card PL-AAAA2222 was NOT saved/);
    expect(screen.queryByRole('button', { name: `${verb} card` })).not.toBeInTheDocument();
    const decision = fetchMock.mock.calls.find((c) => String(c[0]).endsWith(verb === 'Approve' ? '/approve' : '/reject'))!;
    expect(JSON.parse(decision[1].body).redemptionId).toBe('r1');
    // the full list (same tab + filters) is re-read — not just the one card
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    expect(String(listCalls()[1][0])).toBe('/api/scratch/campaigns/camp1/approvals?status=PENDING&limit=50');
    expect(await screen.findByText(/SC-DIW-000009/)).toBeInTheDocument();
  });

  it('a decision is sent once even on a double click', async () => {
    fetchMock.mockResolvedValueOnce(json(page([row()])));
    mount(meOf({}));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve PL-AAAA2222' }));
    let resolve!: (v: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const btn = screen.getByRole('button', { name: 'Approve card' });
    fireEvent.click(btn);
    fireEvent.click(btn);
    resolve(json({ card: row({ approvalStatus: 'APPROVED' }), message: { state: 'WAITING', text: 'waiting', outcomes: [] } }));
    await screen.findByText(/Card PL-AAAA2222 approved/);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/approve'))).toHaveLength(1);
  });

  it.each([
    ['MIS', 'MIS_USER'],
    ['SALES', 'SALES_ASM'],
  ])('%s (without the approve right): a plain note, no list call, no buttons', async (kind, role) => {
    // /me approvals:false for MIS; a SALES user never gets the screen even with a stray approvals:true (kind check).
    mount(meOf({ kind: kind as ScratchMe['kind'], role, nav: { ...meOf({}).nav, approvals: kind === 'SALES' } }));
    expect(await screen.findByText(/Card approvals are done by head office/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Approve/ })).not.toBeInTheDocument();
  });

  it('MIS without the right is told who can turn it on', async () => {
    mount(meOf({ kind: 'MIS', role: 'MIS_USER', readOnly: true, nav: { ...meOf({}).nav, approvals: false } }));
    expect(await screen.findByText(/ask head office to turn on “Can approve scratch cards” for you/)).toBeInTheDocument();
  });

  it('revoked mid-session: a 403 on a card decision closes the dialog, shows the server reason in red, re-reads /me and shows the MIS note (no dead Retry)', async () => {
    const misMe = meOf({ kind: 'MIS', role: 'MIS_USER', readOnly: true, nav: { ...meOf({}).nav, allocate: false, approvals: true } });
    const refresh = vi.fn(async () => undefined);
    fetchMock.mockResolvedValueOnce(json(page([row()])));
    render(
      <ScratchMeContext.Provider value={{ status: 'ready', me: misMe, retry: () => undefined, refresh } as never}>
        <Page />
      </ScratchMeContext.Provider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Approve PL-AAAA2222' }));
    const reason = 'You are not allowed to approve scratch cards. Head office can turn on “Can approve scratch cards” for you on the Approver access screen.';
    fetchMock.mockResolvedValueOnce(json(reason, false, 403));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve card' }));
    expect(await screen.findByTestId('approvals-forbidden')).toHaveTextContent(reason);
    expect(refresh).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByTestId('card-PL-AAAA2222')).not.toBeInTheDocument();
    expect(screen.getByText(/ask head office to turn on “Can approve scratch cards” for you/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('revoked mid-session: a 403 on the list itself shows the reason + note, not an error box with Retry', async () => {
    const misMe = meOf({ kind: 'MIS', role: 'MIS_USER', readOnly: true, nav: { ...meOf({}).nav, approvals: true } });
    fetchMock.mockResolvedValueOnce(json('You are not allowed to approve scratch cards.', false, 403));
    mount(misMe);
    expect(await screen.findByTestId('approvals-forbidden')).toHaveTextContent('You are not allowed to approve scratch cards.');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('MIS WITH the approve right (owner 2026-12-07): the same screen — list, Approve / Reject, Excel download + upload', async () => {
    fetchMock.mockResolvedValue(json(page([row()])));
    mount(meOf({ kind: 'MIS', role: 'MIS_USER', readOnly: true, nav: { ...meOf({}).nav, allocate: false, approvals: true } }));
    const card = await screen.findByTestId('card-PL-AAAA2222');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/scratch/campaigns/camp1/approvals?status=PENDING&limit=50');
    expect(within(card).getByRole('button', { name: 'Approve PL-AAAA2222' })).toBeEnabled();
    expect(within(card).getByRole('button', { name: 'Reject PL-AAAA2222' })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Download Excel/ })).toBeEnabled();
    expect(screen.getByLabelText('Upload filled Excel')).toBeEnabled();
  });

  it('decided rows show who decided, the remark and the approved-message status', async () => {
    fetchMock.mockResolvedValueOnce(
      json(
        page([
          row({
            approvalStatus: 'APPROVED', approvalRemark: 'ok', decidedBy: 'Head Office', decidedAt: '2026-12-01T06:00:00.000Z',
            approvedMessage: { status: 'NOT_CONFIGURED', error: 'the WhatsApp "approved" template is not set in the campaign settings.', createdAt: '', sentAt: null, problem: true, hint: 'Gifsy can re-send it from Payments → Outlet messages.' },
          }),
        ]),
      ),
    );
    mount(meOf({}));
    const card = await screen.findByTestId('card-PL-AAAA2222');
    expect(within(card).getByText(/by Head Office/)).toBeInTheDocument();
    expect(within(card).getByRole('alert')).toHaveTextContent(/Approved message NOT sent — the WhatsApp "approved" template is not set/);
    expect(within(card).getByRole('alert')).toHaveTextContent(/Gifsy can re-send it from Payments → Outlet messages/);
    expect(within(card).queryByRole('button', { name: /Approve/ })).not.toBeInTheDocument();
  });

  it('a SENT message reported NOT delivered is red; a stuck one says never sent; delivered is green', async () => {
    fetchMock.mockResolvedValueOnce(
      json(
        page([
          row({ cardId: 'a', cardNumber: 'PL-A', approvalStatus: 'APPROVED', approvedMessage: { status: 'FAILED', error: 'Not delivered: number blocked', createdAt: '', sentAt: '', problem: true, hint: 'Gifsy can re-send it from Payments → Outlet messages.' } }),
          row({ cardId: 'b', cardNumber: 'PL-B', redemptionId: 'r2', approvalStatus: 'APPROVED', approvedMessage: { status: 'NEVER_SENT', error: 'Never sent — the send step started but did not finish.', createdAt: '', sentAt: null, problem: true, hint: 'Gifsy can re-send it from Payments → Outlet messages.' } }),
          row({ cardId: 'c', cardNumber: 'PL-C', redemptionId: 'r3', approvalStatus: 'APPROVED', approvedMessage: { status: 'DELIVERED', error: null, createdAt: '', sentAt: '', problem: false, hint: null } }),
        ]),
      ),
    );
    mount(meOf({}));
    expect(within(await screen.findByTestId('card-PL-A')).getByRole('alert')).toHaveTextContent(/failed — Not delivered: number blocked.*Gifsy can re-send/);
    expect(within(screen.getByTestId('card-PL-B')).getByRole('alert')).toHaveTextContent(/never sent/);
    expect(within(screen.getByTestId('card-PL-C')).queryByRole('alert')).toBeNull();
    expect(within(screen.getByTestId('card-PL-C')).getByText('Approved message delivered')).toBeInTheDocument();
  });

  it('a slow, older list reply never overwrites the newer one', async () => {
    let resolveOld!: (v: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => (resolveOld = r)));
    mount(meOf({}));
    fetchMock.mockResolvedValueOnce(json(page([row({ cardId: 'n', cardNumber: 'PL-NEW', approvalStatus: 'APPROVED' })])));
    fireEvent.click(screen.getByRole('tab', { name: 'Approved' }));
    expect(await screen.findByTestId('card-PL-NEW')).toBeInTheDocument();
    resolveOld(json(page([row({ cardNumber: 'PL-OLD' })])));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('card-PL-OLD')).not.toBeInTheDocument();
    expect(screen.getByTestId('card-PL-NEW')).toBeInTheDocument();
  });

  it('"Show more" keeps the tiles and never shows a row twice', async () => {
    fetchMock.mockResolvedValueOnce(json(page([row()], { nextCursor: 'c1', total: 2 })));
    mount(meOf({}));
    await screen.findByTestId('card-PL-AAAA2222');
    fetchMock.mockResolvedValueOnce(json(page([row(), row({ cardId: 'c2', cardNumber: 'PL-BBBB3333' })], { summary: null, total: 2 })));
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByTestId('card-PL-BBBB3333')).toBeInTheDocument();
    expect(screen.getAllByTestId('card-PL-AAAA2222')).toHaveLength(1);
    expect(screen.getByLabelText('Approval totals')).toHaveTextContent(/Awaiting approval2 cards/);
  });

  it('status tabs are real tabs: one tab stop, arrow keys move + select, the panel is labelled by the tab', async () => {
    fetchMock.mockResolvedValue(json(page([])));
    mount(meOf({}));
    await screen.findByText(/No card is waiting for approval/);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('tabindex'))).toEqual(['0', '-1', '-1', '-1']);
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', tabs[0].id);
    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Approved' })).toHaveAttribute('aria-selected', 'true'));
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Approved' }));
    await waitFor(() => expect(String(listCalls().at(-1)![0])).toContain('status=APPROVED'));
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Approved' }), { key: 'End' });
    await waitFor(() => expect(screen.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true'));
    fireEvent.keyDown(screen.getByRole('tab', { name: 'All' }), { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Awaiting approval' })).toHaveAttribute('aria-selected', 'true'));
  });

  it('bulk: download hits export.xlsx; preview lists refused rows; blank decisions are neutral; Apply sends file + sha + previewId once', async () => {
    fetchMock.mockResolvedValueOnce(json(page([row()])));
    mount(meOf({}));
    await screen.findByTestId('card-PL-AAAA2222');

    fetchMock.mockResolvedValueOnce(fileReply('scratch-approvals-DIW-2026-12-02.xlsx'));
    fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0].name).toBe('scratch-approvals-DIW-2026-12-02.xlsx');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/scratch/campaigns/camp1/approvals/export.xlsx?status=PENDING');

    fetchMock.mockResolvedValueOnce(json(preview));
    const file = new File(['bytes'], 'filled.xlsx');
    fireEvent.change(screen.getByLabelText('Upload filled Excel'), { target: { files: [file] } });
    const box = await screen.findByTestId('approvals-preview');
    expect(within(box).getByText(/is not a card of this campaign/)).toBeInTheDocument();
    expect(within(box).getByText(/Refused: 1/)).toBeInTheDocument();
    expect(within(box).getByText('1 row had no decision (left unchanged).')).toBeInTheDocument();

    // The full not-applied list comes from the server (same file).
    fetchMock.mockResolvedValueOnce(fileReply('scratch-approvals-not-applied-DIW.xlsx'));
    fireEvent.click(within(box).getByRole('button', { name: 'Download rows not applied' }));
    await waitFor(() => expect(downloads).toHaveLength(2));
    const na = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/import/not-applied.xlsx'))!;
    expect(na[1].method).toBe('POST');
    expect(((na[1].body as FormData).get('file') as File).name).toBe('filled.xlsx');

    let resolveConfirm!: (v: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise((r) => (resolveConfirm = r)));
    fetchMock.mockResolvedValueOnce(json(page([])));
    const applyBtn = within(box).getByRole('button', { name: 'Apply 2 decisions' });
    fireEvent.click(applyBtn);
    fireEvent.click(applyBtn);
    resolveConfirm(json(confirmResult));
    const result = await screen.findByTestId('approvals-result');
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/import/confirm'))).toHaveLength(1);
    expect(result).toHaveTextContent(/Applied: 1 approved \(₹50.00\), 1 rejected/);
    expect(within(result).getByRole('alert')).toHaveTextContent('1 row was not applied');
    expect(within(result).getByText('1 row had no decision (left unchanged).')).toBeInTheDocument();
    const confirm = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/import/confirm'))!;
    const form = confirm[1].body as FormData;
    expect(form.get('fileSha256')).toBe('a'.repeat(64));
    expect(form.get('previewId')).toBe('pv1');
    expect((form.get('file') as File).name).toBe('filled.xlsx');

    // After the import: the full list from the stored import record.
    fetchMock.mockResolvedValueOnce(fileReply('scratch-approvals-not-applied-DIW.xlsx'));
    fireEvent.click(within(result).getByRole('button', { name: 'Download rows not applied' }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/api/scratch/campaigns/camp1/approvals/imports/i1/not-applied.xlsx')).toBe(true));
  });

  it('bulk: only blank-decision rows ⇒ no red "not applied" alert; a failed part is loud', async () => {
    fetchMock.mockResolvedValueOnce(json(page([])));
    mount(meOf({}));
    await screen.findByText(/No card is waiting for approval/);
    fetchMock.mockResolvedValueOnce(json({ ...preview, counts: { ...preview.counts, refused: 0 }, skipped: [], skippedTotal: 0, noDecision: [{ rowNumber: 3, cardNumber: 'X' }], noDecisionTotal: 250, noDecisionTruncated: true }));
    fireEvent.change(screen.getByLabelText('Upload filled Excel'), { target: { files: [new File(['b'], 'f.xlsx')] } });
    const box = await screen.findByTestId('approvals-preview');
    expect(within(box).getByText(/and 249 more/)).toBeInTheDocument();
    fetchMock.mockResolvedValueOnce(
      json({ ...confirmResult, skipped: [], skippedTotal: 0, noDecisionTotal: 250, partsFailed: 1, partsNote: '1 part of 2 could not be saved — their rows are listed as not applied.' }),
    );
    fetchMock.mockResolvedValueOnce(json(page([])));
    fireEvent.click(within(box).getByRole('button', { name: /Apply/ }));
    const result = await screen.findByTestId('approvals-result');
    const alerts = within(result).getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(/1 part of 2 could not be saved/);
    expect(within(result).getByText('250 rows had no decision (left unchanged).')).toBeInTheDocument();
  });

  it('bulk: an unreadable file shows the server reason loudly, nothing previewed', async () => {
    fetchMock.mockResolvedValueOnce(json(page([])));
    mount(meOf({}));
    await screen.findByText(/No card is waiting for approval/);
    fetchMock.mockResolvedValueOnce(json({ message: 'The file has no "Decision" column — use the approvals Excel file from this page. No rows were read.' }, false, 400));
    fireEvent.change(screen.getByLabelText('Upload filled Excel'), { target: { files: [new File(['x'], 'bad.xlsx')] } });
    expect(await screen.findByText(/The file was not read: The file has no "Decision" column/)).toBeInTheDocument();
    expect(screen.queryByTestId('approvals-preview')).not.toBeInTheDocument();
  });
});
