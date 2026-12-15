/// <reference types="vitest/globals" />
/**
 * /scratch/transactions — Gifsy admin "Edit" / "Delete" of an unpaid redemption (owner-approved 2026-12-15):
 * shown ONLY for GIFSY_ADMIN; locked / deleted states; delete preview + reason + requestId (same id on retry);
 * loud refusals; edit sends only the changed fields, field errors next to the field, link-failure warning.
 * Run: npx vitest run src/app/scratch/transactions/__tests__/manage-redemption.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/scratch/transactions',
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...p}>
      {children}
    </a>
  ),
}));
vi.mock('@/lib/download', () => ({ downloadBlob: vi.fn() }));

import Page from '../page';
import { ScratchMeContext, type ScratchMe } from '@/lib/scratch/me';
import type { ScratchTxRow } from '@/lib/scratch/reports';
import type { ManageRedemption } from '@/lib/scratch/manage-redemption';

const REF = 'SC-DIW-000001';
const campaign = { id: 'camp1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE' as const, live: true, closedReason: null, clubs: [{ id: 'club1', name: 'Gold', sortOrder: 1 }] };
const meOf = (over: Partial<ScratchMe>): ScratchMe => ({
  role: 'GIFSY_ADMIN', kind: 'GIFSY', readOnly: false, seesAmounts: true, canExport: true, sales: null, campaigns: [campaign],
  nav: { dashboard: true, allocate: true, redeem: false, transactions: true, setup: true, unclaimed: true, reports: true, approvals: true, cardHistory: true },
  ...over,
});
const row = (): ScratchTxRow => ({
  id: 'r1', ref: REF, createdAt: '2026-12-01T05:00:00.000Z', outletCode: '10001', outletName: 'Sharma Stores', inList: true,
  outletMobile: '9876543201', club: { id: 'club1', name: 'Gold' }, cardCount: 2, casesBefore: '0', casesAfter: '12', outletProgress: 'LINK_SENT',
  firstOpenedAt: null, upiCaptured: false, scratchCompletedAt: null, linkIssuedAt: '2026-12-01T05:00:00.000Z', linkSendCount: 1, zoneKey: null, zoneLabel: null,
  redeemedBy: { id: 'su1', name: 'Ravi Kumar', employeeCode: 'E1', levelCode: 'XSR', removed: false },
  cards: [
    { id: 'c1', cardNumber: 'PL-AAAAAAAA', slot: 1, revealed: false, revealedAt: null, amountPaise: '5000', amountHidden: false, approvalStatus: null, payoutStatus: 'NONE' },
    { id: 'c2', cardNumber: 'PL-BBBBBBBB', slot: 2, revealed: false, revealedAt: null, amountPaise: '7000', amountHidden: false, approvalStatus: null, payoutStatus: 'NONE' },
  ],
  totalAmountPaise: '12000', revealedAmountPaise: '0',
  delivery: [{ channel: 'WHATSAPP', status: 'SENT', error: null, at: '2026-12-01T05:00:00.000Z', neverSent: false, problem: false }],
  deliveryProblem: false, canResend: true, resendBlockedReason: null, canRotateLink: true, flags: [],
} as unknown as ScratchTxRow);

const manage = (over: Partial<ManageRedemption> = {}): ManageRedemption => ({
  redemption: {
    id: 'r1', ref: REF, createdAt: '2026-12-01T05:00:00.000Z',
    outlet: { id: 'o1', outletCode: '10001', name: 'Sharma Stores', beatName: null, noIdYet: false, display: 'Sharma Stores (10001)' },
    mobile: '9876543201', cardCount: 2, club: { id: 'club1', name: 'Gold' }, outletProgress: 'LINK_SENT',
    rep: { salesUserId: 'su1', name: 'Ravi Kumar', employeeCode: 'E1' }, deleted: null,
  },
  locked: false, lockedMessage: null, paymentFiles: [], outletMapping: false,
  upiCorrection: { outletId: 'o1', outletCode: '10001', upiId: null },
  deletePreview: { cardCount: 2, repName: 'Ravi Kumar', text: "2 cards go back to Ravi Kumar; the outlet's link stops working; the outlet can be given cards again." },
  ...over,
});

type Reply = { status: number; body: unknown } | Error | Promise<{ status: number; body: unknown } | Error>;
const ok = (data: unknown): Reply => ({ status: 200, body: { success: true, data } });
const fail = (status: number, error: string, details?: Record<string, unknown>): Reply => ({ status, body: { success: false, error, ...(details ? { details } : {}) } });

let manageData: ManageRedemption;
let rowData: () => ScratchTxRow;
/** What the list returns for a re-read of the row (q = its ref); default: the row as it is. */
let listItems: () => ScratchTxRow[];
let posts: Reply[];
let outletRows: unknown[];
let fetchMock: ReturnType<typeof vi.fn>;
const toResponse = async (r: Reply) => {
  r = await r;
  if (r instanceof Error) throw r;
  return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
};

beforeEach(() => {
  manageData = manage();
  rowData = row;
  listItems = () => [rowData()];
  posts = [];
  outletRows = [];
  try { localStorage.clear(); } catch { /* ignore */ }
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/redemptions?') || url.endsWith('/redemptions')) {
      const items = String(url).includes('q=') ? listItems() : [rowData()];
      return toResponse(ok({ campaign, scope: 'all', seesAmounts: true, canExport: true, total: items.length, items, nextCursor: null }));
    }
    if (url.endsWith('/redemptions/r1/manage')) return toResponse(ok(manageData));
    if ((url.endsWith('/redemptions/r1/delete') || url.endsWith('/redemptions/r1/edit')) && init?.method === 'POST') {
      const r = posts.shift();
      if (!r) throw new Error(`unexpected POST ${url}`);
      return toResponse(r);
    }
    if (url.startsWith('/api/scratch/setup/campaigns/camp1/outlets')) return toResponse(ok({ total: outletRows.length, page: 1, pageSize: 20, rows: outletRows }));
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const page = (me: ScratchMe) => (
  <ScratchMeContext.Provider value={{ status: 'ready', me, retry: () => {} }}>
    <Page />
  </ScratchMeContext.Provider>
);
const openRow = async () => {
  const item = await screen.findByTestId(`tx-${REF}`);
  fireEvent.click(within(item).getByRole('button', { expanded: false }));
  return item;
};
const postCalls = (suffix: string) =>
  fetchMock.mock.calls.filter((c) => String(c[0]).endsWith(suffix) && (c[1] as RequestInit | undefined)?.method === 'POST').map((c) => JSON.parse((c[1] as RequestInit).body as string));
const listLoads = () => fetchMock.mock.calls.filter((c) => String(c[0]).includes('/redemptions?')).length;

describe('Edit / Delete — who sees them', () => {
  it.each([
    ['CLIENT_ADMIN (head office)', { role: 'CLIENT_ADMIN', kind: 'HO' as const }],
    ['GIFSY_STAFF', { role: 'GIFSY_STAFF', kind: 'GIFSY' as const }],
    ['MIS', { role: 'MIS_USER', kind: 'MIS' as const, readOnly: true }],
    ['a sales role', { role: 'SALES_ASM', kind: 'SALES' as const, seesAmounts: false }],
  ])('%s: no Edit / Delete', async (_n, over) => {
    render(page(meOf(over)));
    const item = await openRow();
    await within(item).findByTestId(`tx-detail-${REF}`);
    expect(within(item).queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(within(item).queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  it('GIFSY_ADMIN: Edit and Delete are on the redemption', async () => {
    render(page(meOf({})));
    const item = await openRow();
    expect(await within(item).findByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(within(item).getByRole('button', { name: 'Delete' })).toBeInTheDocument();
  });
});

describe('Edit / Delete — states from the server', () => {
  it('locked: shows the lockedMessage, no form, a Close button', async () => {
    manageData = manage({ locked: true, lockedMessage: 'Locked — card(s) already in payment file PAY-PL25-3 (12 Dec 2026).', paymentFiles: [{ code: 'PAY-PL25-3', createdAt: '2026-12-12T05:00:00.000Z' }] });
    render(page(meOf({})));
    const item = await openRow();
    fireEvent.click(await within(item).findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByTestId('manage-locked')).toHaveTextContent('Locked — card(s) already in payment file PAY-PL25-3 (12 Dec 2026).');
    expect(within(dialog).queryByLabelText(/Reason/)).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /Delete redemption/ })).toBeNull();
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Close' }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('already deleted: says so with the reason and nothing else', async () => {
    manageData = manage({ redemption: { ...manage().redemption, deleted: { at: '2026-12-10T05:00:00.000Z', by: 'Gita', reason: 'wrong outlet' } } });
    render(page(meOf({})));
    const item = await openRow();
    fireEvent.click(await within(item).findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByTestId('manage-deleted')).toHaveTextContent('This redemption was deleted by Gifsy: wrong outlet');
    expect(within(dialog).queryByLabelText('Outlet mobile')).toBeNull();
  });
});

describe('Delete', () => {
  it('shows deletePreview.text; Confirm waits for a 5+ character reason; sends reason + requestId; success banner + list reload', async () => {
    posts = [ok({ replayed: false, ref: REF, cardsReturned: 2, returnedTo: 'Ravi Kumar', messagesCancelled: 1, message: 'Deleted SC-DIW-000001 — 2 cards are back with Ravi Kumar.' })];
    render(page(meOf({})));
    const item = await openRow();
    fireEvent.click(await within(item).findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByTestId('delete-preview')).toHaveTextContent("2 cards go back to Ravi Kumar; the outlet's link stops working; the outlet can be given cards again.");
    const confirm = within(dialog).getByRole('button', { name: 'Delete redemption' });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'abc' } });
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByText(/3\/500 characters — at least 5/)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'wrong outlet' } });
    expect(confirm).toBeEnabled();
    const before = listLoads();
    fireEvent.click(confirm);
    expect(await screen.findByTestId('manage-outcome')).toHaveTextContent('Deleted SC-DIW-000001 — 2 cards are back with Ravi Kumar.');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(listLoads()).toBeGreaterThan(before));
    const sent = postCalls('/delete');
    expect(sent).toHaveLength(1);
    expect(sent[0].reason).toBe('wrong outlet');
    expect(typeof sent[0].requestId).toBe('string');
    expect(sent[0].requestId.length).toBeGreaterThan(8);
  });

  it('a network error, then a retry, reuses the SAME requestId', async () => {
    posts = [new Error('offline'), ok({ replayed: true, ref: REF, cardsReturned: 2, returnedTo: 'Ravi Kumar', messagesCancelled: 0, message: 'Deleted.' })];
    render(page(meOf({})));
    const item = await openRow();
    fireEvent.click(await within(item).findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(await within(dialog).findByLabelText(/Reason/), { target: { value: 'duplicate entry' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete redemption' }));
    expect(await within(dialog).findByTestId('manage-error')).toHaveTextContent(/not confirmed.*Couldn't reach the server.*safe/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete redemption' }));
    expect(await screen.findByTestId('manage-outcome')).toHaveTextContent('Deleted.');
    const sent = postCalls('/delete');
    expect(sent).toHaveLength(2);
    expect(sent[1].requestId).toBe(sent[0].requestId);
  });

  it('a fresh dialog gets a NEW requestId', async () => {
    posts = [fail(409, 'Another change is in progress.'), fail(409, 'Another change is in progress.')];
    render(page(meOf({})));
    const item = await openRow();
    for (let i = 0; i < 2; i++) {
      fireEvent.click(await within(item).findByRole('button', { name: 'Delete' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(await within(dialog).findByLabelText(/Reason/), { target: { value: 'duplicate entry' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete redemption' }));
      await within(dialog).findByTestId('manage-error');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    const sent = postCalls('/delete');
    expect(sent[1].requestId).not.toBe(sent[0].requestId);
  });

  it('409 locked: the server message is shown loudly and the dialog stays open', async () => {
    posts = [fail(409, 'Locked — card(s) already in payment file PAY-PL25-3 (12 Dec 2026).')];
    render(page(meOf({})));
    const item = await openRow();
    fireEvent.click(await within(item).findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(await within(dialog).findByLabelText(/Reason/), { target: { value: 'wrong outlet' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete redemption' }));
    const err = await within(dialog).findByTestId('manage-error');
    expect(err).toHaveTextContent('Locked — card(s) already in payment file PAY-PL25-3 (12 Dec 2026).');
    expect(err).toHaveAttribute('role', 'alert');
    expect(screen.queryByTestId('manage-outcome')).toBeNull();
  });
});

describe('Edit', () => {
  const openEdit = async () => {
    const item = await openRow();
    fireEvent.click(await within(item).findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByLabelText('Outlet mobile');
    return dialog;
  };

  it('prefills the mobile, links to the UPI correction, says cases are not editable; refuses a submit with nothing changed', async () => {
    render(page(meOf({})));
    const dialog = await openEdit();
    expect(within(dialog).getByLabelText('Outlet mobile')).toHaveValue('9876543201');
    expect(within(dialog).getByTestId('manage-upi-link')).toHaveAttribute('href', '/scratch/payments?c=camp1');
    expect(dialog).toHaveTextContent('find outlet 10001');
    expect(dialog).toHaveTextContent('To fix cases, delete this redemption and redo it.');
    expect(within(dialog).queryByLabelText('New outlet with no ID')).toBeNull(); // mapping off
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'checking' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    expect(await within(dialog).findByTestId('manage-error')).toHaveTextContent(/Nothing changed/);
    expect(postCalls('/edit')).toHaveLength(0);
  });

  it('sends ONLY the changed mobile; the success banner shows the server message', async () => {
    posts = [ok({ replayed: false, ref: REF, changed: { mobile: { from: '98xxxxxx01', to: '98xxxxxx02' } }, link: { channels: ['WHATSAPP', 'SMS'], allSent: true, failures: [] }, message: 'Saved. A new link went to the new mobile.' })];
    render(page(meOf({})));
    const dialog = await openEdit();
    fireEvent.change(within(dialog).getByLabelText('Outlet mobile'), { target: { value: '9876543202' } });
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'mobile typo' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    const banner = await screen.findByTestId('manage-outcome');
    expect(banner).toHaveTextContent('Saved. A new link went to the new mobile.');
    expect(banner).toHaveAttribute('role', 'status');
    const sent = postCalls('/edit');
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0]).sort()).toEqual(['mobile', 'reason', 'requestId']);
    expect(sent[0].mobile).toBe('9876543202');
  });

  it('details.field = mobile puts the server error next to Outlet mobile', async () => {
    posts = [fail(422, 'This mobile belongs to a sales user.', { field: 'mobile' })];
    render(page(meOf({})));
    const dialog = await openEdit();
    fireEvent.change(within(dialog).getByLabelText('Outlet mobile'), { target: { value: '9000000000' } });
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'mobile typo' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    const mobile = within(dialog).getByLabelText('Outlet mobile');
    await waitFor(() => expect(mobile).toHaveAttribute('aria-invalid', 'true'));
    const errId = mobile.getAttribute('aria-describedby')!;
    expect(dialog.querySelector(`#${errId}`)).toHaveTextContent('This mobile belongs to a sales user.');
    expect(within(dialog).queryByTestId('manage-error')).toBeNull();
  });

  it('a link that did not go out on every channel is a warning naming the channel and the error', async () => {
    posts = [ok({ replayed: false, ref: REF, changed: { mobile: { from: 'a', to: 'b' } }, link: { channels: ['WHATSAPP', 'SMS'], allSent: false, failures: [{ channel: 'SMS', status: 'FAILED', error: 'DLT refused' }] }, message: 'Saved.' })];
    render(page(meOf({})));
    const dialog = await openEdit();
    fireEvent.change(within(dialog).getByLabelText('Outlet mobile'), { target: { value: '9876543202' } });
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'mobile typo' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    const banner = await screen.findByTestId('manage-outcome');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('Saved.');
    expect(banner).toHaveTextContent('SMS: not sent — DLT refused');
  });

  it('moving to an outlet picked from the list sends outletId only; a typed ID sends outletCode', async () => {
    outletRows = [{ id: 'o2', outletCode: '10002', name: 'Gupta Traders', inList: true, beatName: 'B1' }];
    posts = [ok({ replayed: false, ref: REF, changed: { outlet: { from: '10001', to: '10002' } }, link: null, message: 'Moved to Gupta Traders (10002).' })];
    render(page(meOf({})));
    const dialog = await openEdit();
    fireEvent.click(within(dialog).getByLabelText('Move to an outlet from the list'));
    fireEvent.change(within(dialog).getByLabelText('Search outlets'), { target: { value: 'gupta' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Search' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: /Gupta Traders/ }));
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'wrong outlet' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByTestId('manage-outcome')).toHaveTextContent('Moved to Gupta Traders (10002).');
    expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/api/scratch/setup/campaigns/camp1/outlets?q=gupta&pageSize=20')).toBe(true);
    const sent = postCalls('/edit');
    expect(Object.keys(sent[0]).sort()).toEqual(['outletId', 'reason', 'requestId']);
    expect(sent[0].outletId).toBe('o2');
  });

  it('typed outlet ID → outletCode; with the mapping on, "New outlet with no ID" sends name + beat', async () => {
    manageData = manage({ outletMapping: true });
    posts = [fail(422, 'No outlet with ID 99999 in this campaign.', { field: 'outlet' }), ok({ replayed: false, ref: REF, changed: {}, link: null, message: 'Moved to a new outlet.' })];
    render(page(meOf({})));
    const dialog = await openEdit();
    fireEvent.click(within(dialog).getByLabelText('Type an outlet ID (not in the list)'));
    fireEvent.change(within(dialog).getByLabelText('Outlet ID'), { target: { value: '99999' } });
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'wrong outlet' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    expect(await within(dialog).findByText('No outlet with ID 99999 in this campaign.')).toBeInTheDocument();
    expect(postCalls('/edit')[0]).toMatchObject({ outletCode: '99999' });
    expect(Object.keys(postCalls('/edit')[0])).not.toContain('outletId');

    fireEvent.click(within(dialog).getByLabelText('New outlet with no ID'));
    fireEvent.change(within(dialog).getByLabelText('Outlet name'), { target: { value: 'Ravi Kirana' } });
    fireEvent.change(within(dialog).getByLabelText('Beat'), { target: { value: 'North 1' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByTestId('manage-outcome')).toHaveTextContent('Moved to a new outlet.');
    const second = postCalls('/edit')[1];
    expect(Object.keys(second).sort()).toEqual(['newOutletBeat', 'newOutletName', 'reason', 'requestId']);
    expect(second.requestId).toBe(postCalls('/edit')[0].requestId); // same dialog ⇒ same requestId
  });
});

// ── Audit fixes 2026-12-15 ────────────────────────────────────────────────────────────────────────────────────────

const LINES = [
  '2 cards go back to Ravi Kumar; they can be given again.',
  'The outlet already scratched and saw ₹150.',
  'Head office approved 2 cards (₹150) — these approvals are discarded.',
  "The outlet's UPI ID, club and mobile link are cleared.",
  "The outlet is NOT sent any message; its link will just say it's no longer valid.",
  'The outlet can be given cards again.',
  'This cannot be undone.',
];
const openDialog = async (name: 'Edit' | 'Delete') => {
  const item = await openRow();
  fireEvent.click(await within(item).findByRole('button', { name }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByLabelText(/Reason/);
  return dialog;
};
const deferred = () => {
  let resolve!: (r: { status: number; body: unknown } | Error) => void;
  const promise = new Promise<{ status: number; body: unknown } | Error>((r) => (resolve = r));
  return { promise, resolve };
};
const qLoads = () => fetchMock.mock.calls.filter((c) => String(c[0]).includes('/redemptions?') && String(c[0]).includes(`q=${REF}`)).length;

describe('Delete confirm — the server’s lines', () => {
  it('renders EVERY line as a list; "This cannot be undone." stands out; the summary + lines describe the dialog', async () => {
    manageData = manage({ deletePreview: { cardCount: 2, repName: 'Ravi Kumar', text: 'old text', lines: LINES } });
    render(page(meOf({})));
    const dialog = await openDialog('Delete');
    const list = within(dialog).getByTestId('delete-preview');
    expect(list.tagName).toBe('UL');
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent?.replace('⚠ ', ''))).toEqual(LINES);
    expect(within(dialog).getByTestId('delete-undone')).toHaveTextContent('This cannot be undone.');
    expect(within(dialog).getByTestId('delete-undone').className).toMatch(/font-bold/);
    expect(dialog).not.toHaveTextContent('old text');
    const descId = dialog.getAttribute('aria-describedby')!;
    const desc = document.getElementById(descId)!;
    expect(desc).toHaveTextContent('This cannot be undone.');
    expect(desc).toHaveTextContent('Ravi Kumar');
  });

  it('falls back to deletePreview.text when the server sends no lines', async () => {
    render(page(meOf({})));
    const dialog = await openDialog('Delete');
    expect(within(dialog).getByTestId('delete-preview').tagName).toBe('P');
    expect(within(dialog).getByTestId('delete-preview')).toHaveTextContent("the outlet's link stops working");
  });
});

describe('Both dialogs — summary, hint, description', () => {
  it.each(['Edit', 'Delete'] as const)('%s: shows the outlet progress in plain words and the reason hint', async (name) => {
    manageData = manage({ redemption: { ...manage().redemption, outletProgress: 'UPI_CAPTURED' } });
    render(page(meOf({})));
    const dialog = await openDialog(name);
    expect(within(dialog).getByTestId('manage-progress')).toHaveTextContent('UPI given');
    expect(dialog).not.toHaveTextContent('UPI_CAPTURED');
    expect(within(dialog).getByText(/Visible to the rep and their managers in card history\./)).toBeInTheDocument();
    expect(document.getElementById(dialog.getAttribute('aria-describedby')!)).toHaveTextContent('Outlet progress');
  });
});

describe('Edit — mobile field', () => {
  it.each([
    ['+91 98765 43210', '9876543210'],
    ['098765 43210', '9876543210'],
    ['98765-43210', '9876543210'],
  ])('paste "%s" → "%s", no error', async (pasted, expected) => {
    render(page(meOf({})));
    const dialog = await openDialog('Edit');
    const mobile = within(dialog).getByLabelText('Outlet mobile');
    expect(mobile).not.toHaveAttribute('maxLength');
    fireEvent.change(mobile, { target: { value: pasted } });
    expect(mobile).toHaveValue(expected);
    expect(mobile).not.toHaveAttribute('aria-invalid');
  });

  it('13 digits → kept in full (never cut to 10) with an error; Save does not send', async () => {
    render(page(meOf({})));
    const dialog = await openDialog('Edit');
    const mobile = within(dialog).getByLabelText('Outlet mobile');
    fireEvent.change(mobile, { target: { value: '4567891234567' } });
    expect(mobile).toHaveValue('4567891234567');
    expect(mobile).toHaveAttribute('aria-invalid', 'true');
    expect(document.getElementById(mobile.getAttribute('aria-describedby')!)).toHaveTextContent("Enter the outlet's 10-digit mobile number.");
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'mobile typo' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await within(dialog).findByText("Enter the outlet's 10-digit mobile number.");
    expect(postCalls('/edit')).toHaveLength(0);
  });

  it('the refused outlet ID field is marked aria-invalid and points at the server error', async () => {
    posts = [fail(422, 'No outlet with ID 99999 in this campaign.', { field: 'outlet' })];
    render(page(meOf({})));
    const dialog = await openDialog('Edit');
    fireEvent.click(within(dialog).getByLabelText('Type an outlet ID (not in the list)'));
    fireEvent.change(within(dialog).getByLabelText('Outlet ID'), { target: { value: '99999' } });
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'wrong outlet' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    const input = within(dialog).getByLabelText('Outlet ID');
    await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'));
    expect(document.getElementById(input.getAttribute('aria-describedby')!)).toHaveTextContent('No outlet with ID 99999 in this campaign.');
  });
});

describe('Edit — no link sent', () => {
  it('linkNotSent: a neutral info banner (role=status, not green, not red) with the server message', async () => {
    posts = [ok({ replayed: false, ref: REF, changed: { mobile: { from: 'a', to: 'b' } }, link: null, linkNotSent: 'CAMPAIGN_CLOSED', message: 'Mobile updated. No link sent — the campaign is closed.' })];
    render(page(meOf({})));
    const dialog = await openDialog('Edit');
    fireEvent.change(within(dialog).getByLabelText('Outlet mobile'), { target: { value: '9876543202' } });
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'mobile typo' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    const banner = await screen.findByTestId('manage-outcome');
    expect(banner).toHaveTextContent('Mobile updated. No link sent — the campaign is closed.');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveAttribute('data-tone', 'info');
    expect(banner.className).not.toMatch(/emerald|red-/);
  });
});

describe('Edit — the UPI entered through the old link is cleared on a mobile change (owner 2026-12-15)', () => {
  const NOTICE = 'The UPI ID entered through the old link (ra**vi@ybl) will be cleared; the new number will be asked for UPI.';
  it('the notice appears only once the mobile is changed, before Save', async () => {
    manageData = manage({ mobileEditUpiNotice: NOTICE });
    render(page(meOf({})));
    const dialog = await openDialog('Edit');
    expect(within(dialog).queryByTestId('mobile-upi-notice')).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('Outlet mobile'), { target: { value: '9876543202' } });
    expect(await within(dialog).findByTestId('mobile-upi-notice')).toHaveTextContent(NOTICE);
  });
  it('no notice when there is no link UPI to clear', async () => {
    manageData = manage({ mobileEditUpiNotice: null });
    render(page(meOf({})));
    const dialog = await openDialog('Edit');
    fireEvent.change(within(dialog).getByLabelText('Outlet mobile'), { target: { value: '9876543202' } });
    expect(within(dialog).queryByTestId('mobile-upi-notice')).toBeNull();
  });
});

describe('Edit — link outcome not known yet (replay during the send)', () => {
  it('linkPending: an AMBER banner with the server message — never green, never "not sent"', async () => {
    const msg = `${REF} updated: Mobile a → b. A new link is being sent to the new number — the outcome is not known yet. Check the link’s delivery on this redemption (Transactions) before pressing Resend. The old link no longer works.`;
    posts = [ok({ replayed: true, ref: REF, changed: { mobile: { from: 'a', to: 'b' } }, link: null, linkNotSent: null, linkPending: true, message: msg })];
    render(page(meOf({})));
    const dialog = await openDialog('Edit');
    fireEvent.change(within(dialog).getByLabelText('Outlet mobile'), { target: { value: '9876543202' } });
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'mobile typo' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    const banner = await screen.findByTestId('manage-outcome');
    expect(banner).toHaveTextContent('the outcome is not known yet');
    expect(banner).toHaveAttribute('data-tone', 'warning');
    expect(banner.className).not.toMatch(/emerald/);
    expect(banner).not.toHaveTextContent(/not sent/i);
  });
});

describe('Stale rows and unknown outcomes refresh the list', () => {
  it.each(['Delete', 'Edit'] as const)('%s: 409 "already deleted" → shown loudly on the page, the row is re-read and removed', async (name) => {
    posts = [fail(409, 'This redemption was already deleted by Gifsy (Gita) on 15 Dec 2026.')];
    listItems = () => []; // the deleted redemption is no longer listed
    render(page(meOf({})));
    const dialog = await openDialog(name);
    if (name === 'Edit') fireEvent.change(within(dialog).getByLabelText('Outlet mobile'), { target: { value: '9876543202' } });
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'wrong outlet' } });
    fireEvent.click(within(dialog).getByRole('button', { name: name === 'Delete' ? 'Delete redemption' : 'Save changes' }));
    const banner = await screen.findByTestId('manage-outcome');
    expect(banner).toHaveTextContent('This redemption was already deleted by Gifsy (Gita) on 15 Dec 2026.');
    expect(banner).toHaveAttribute('role', 'alert');
    await waitFor(() => expect(qLoads()).toBe(1));
    await waitFor(() => expect(screen.queryByTestId(`tx-${REF}`)).toBeNull());
    expect(screen.getByText(/^0 redemptions · showing 0$/)).toBeInTheDocument();
  });

  it('closing after an UNKNOWN outcome (no reply) re-reads the row; closing after a definite refusal does not', async () => {
    posts = [new Error('offline')];
    render(page(meOf({})));
    let dialog = await openDialog('Delete');
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'duplicate entry' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete redemption' }));
    await within(dialog).findByTestId('manage-error');
    expect(qLoads()).toBe(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(qLoads()).toBe(1));

    posts = [fail(422, 'Write a clearer reason.')];
    const item = screen.getByTestId(`tx-${REF}`);
    fireEvent.click(await within(item).findByRole('button', { name: 'Delete' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(await within(dialog).findByLabelText(/Reason/), { target: { value: 'duplicate entry' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete redemption' }));
    await within(dialog).findByTestId('manage-error');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(qLoads()).toBe(1);
  });

  it('a 5xx is also an unknown outcome: closing with the X re-reads the row', async () => {
    posts = [fail(503, 'Server busy')];
    render(page(meOf({})));
    const dialog = await openDialog('Delete');
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'duplicate entry' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete redemption' }));
    expect(await within(dialog).findByTestId('manage-error')).toHaveTextContent(/not confirmed/);
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Close' })[0]);
    await waitFor(() => expect(qLoads()).toBe(1));
  });

  it('after a success only the row is re-read (no full reload): the list stays, the banner takes focus', async () => {
    posts = [ok({ replayed: false, ref: REF, cardsReturned: 2, returnedTo: 'Ravi Kumar', messagesCancelled: 0, message: 'Deleted.' })];
    listItems = () => [];
    render(page(meOf({})));
    const dialog = await openDialog('Delete');
    const fullLoads = listLoads();
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'wrong outlet' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete redemption' }));
    const banner = await screen.findByTestId('manage-outcome');
    await waitFor(() => expect(document.activeElement).toBe(banner));
    expect(banner).toHaveAttribute('tabindex', '-1');
    await waitFor(() => expect(qLoads()).toBe(1));
    expect(listLoads() - qLoads()).toBe(fullLoads); // no full list reload
    expect(screen.queryByText('Loading redemptions…')).toBeNull();
  });
});

describe('Locked rows', () => {
  it.each(['EXPORTED', 'PAID', 'FAILED'])('a card with payout %s: "Locked — in a payment file", no Edit / Delete', async (st) => {
    rowData = () => {
      const r = row();
      return { ...r, cards: [r.cards[0], { ...r.cards[1], payoutStatus: st }] } as ScratchTxRow;
    };
    render(page(meOf({})));
    const item = await openRow();
    expect(await within(item).findByTestId(`manage-locked-${REF}`)).toHaveTextContent('Locked — in a payment file');
    expect(within(item).queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(within(item).queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  it('others never see the locked note', async () => {
    rowData = () => ({ ...row(), cards: row().cards.map((c) => ({ ...c, payoutStatus: 'PAID' })) }) as ScratchTxRow;
    render(page(meOf({ role: 'CLIENT_ADMIN', kind: 'HO' })));
    const item = await openRow();
    await within(item).findByTestId(`tx-detail-${REF}`);
    expect(within(item).queryByTestId(`manage-locked-${REF}`)).toBeNull();
  });
});

describe('Closing while a request is in flight', () => {
  it('Escape keeps the dialog open and shows "Working… please wait"; the result then shows', async () => {
    const d = deferred();
    posts = [d.promise];
    render(page(meOf({})));
    const dialog = await openDialog('Delete');
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'wrong outlet' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete redemption' }));
    await within(dialog).findByRole('button', { name: 'Working…' });
    const cue = within(dialog).getByTestId('manage-busy-cue');
    expect(cue).toHaveAttribute('aria-live', 'polite');
    expect(cue).toHaveTextContent('');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(cue).toHaveTextContent(/Working… please wait/));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Close' })[0]);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    d.resolve(ok({ replayed: false, ref: REF, cardsReturned: 2, returnedTo: 'Ravi Kumar', messagesCancelled: 0, message: 'Deleted.' }) as { status: number; body: unknown });
    expect(await screen.findByTestId('manage-outcome')).toHaveTextContent('Deleted.');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
