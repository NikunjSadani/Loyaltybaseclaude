/// <reference types="vitest/globals" />
/**
 * /scratch/setup/cards/[campaignId] (WP-W3).
 * CP1 pool per club + a club with no cards is flagged
 * CP2 form: client check lists every problem and sends nothing
 * CP3 form: review dialog shows totals; create posts the lines; success + reload
 * CP4 form: a server refusal lists every reason
 * CP5 Excel: preview lists rejected rows + blocking; confirm disabled; a clean preview confirms with the same file
 * CP6 batches: non-cancellable batch shows why; cancel needs a reason and posts it
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useParams: () => ({ campaignId: 'c1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/scratch/setup/cards/c1',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

import CardsPage from '../[campaignId]/page';

const summary = (over: Record<string, unknown> = {}) => ({
  campaign: { id: 'c1', code: 'PL25', name: 'Pladis 25', cardPrefix: 'PL' },
  clubs: [
    {
      id: 'k1', name: 'Gold', hasCards: true, cardCount: 1000, drawnCount: 12, totalValuePaise: '2500000',
      denominations: [
        { amountPaise: '1000', totalCount: 700, drawnCount: 10, remaining: 690, sharePct: 70 },
        { amountPaise: '5000', totalCount: 300, drawnCount: 2, remaining: 298, sharePct: 30 },
      ],
    },
    { id: 'k2', name: 'Silver', hasCards: false, cardCount: 0, drawnCount: 0, totalValuePaise: '0', denominations: [] },
  ],
  batches: [
    {
      id: 'b1', source: 'FORM', fileName: null, cardCount: 1000, totalPaise: '2200000',
      lines: [{ clubId: 'k1', clubName: 'Gold', amountPaise: '1000', count: 700 }, { clubId: 'k1', clubName: 'Gold', amountPaise: '5000', count: 300 }],
      createdAt: '2026-11-30T06:00:00.000Z', createdByName: 'Gifsy Admin', cancelledAt: null, cancelledByName: null, cancelReason: null,
      cardsInPool: 988, cardsHeld: 0, cardsIssued: 12, cancellable: false, cancelBlockers: ['12 of its cards are already issued to outlets.'],
    },
    {
      id: 'b2', source: 'EXCEL', fileName: 'stock.xlsx', cardCount: 10, totalPaise: '50000',
      lines: [{ clubId: 'k1', clubName: 'Gold', amountPaise: '5000', count: 10 }],
      createdAt: '2026-11-30T07:00:00.000Z', createdByName: 'Gifsy Admin', cancelledAt: null, cancelledByName: null, cancelReason: null,
      cardsInPool: 10, cardsHeld: 0, cardsIssued: 0, cancellable: true, cancelBlockers: [],
    },
  ],
  ...over,
});

type Route = (url: string, init?: RequestInit) => { status: number; body: unknown } | undefined;
let routes: Route[] = [];
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  for (const r of routes) {
    const hit = r(url, init);
    if (hit) return { ok: hit.status < 400, status: hit.status, json: async () => hit.body } as unknown as Response;
  }
  return { ok: false, status: 404, json: async () => ({ success: false, error: `no route ${url}` }) } as unknown as Response;
});
const ok = (data: unknown) => ({ status: 200, body: { success: true, data } });
const BASE = '/api/scratch/setup/campaigns/c1/cards';

beforeEach(() => {
  routes = [(u, i) => (u === BASE && !i?.method ? ok(summary()) : undefined)];
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

const posts = (url: string) => fetchMock.mock.calls.filter(([u, i]) => u === url && (i as RequestInit | undefined)?.method === 'POST');

describe('cards page', () => {
  it('CP1 shows the pool per club and flags a club with no cards', async () => {
    render(<CardsPage />);
    const pool = await screen.findByRole('table', { name: 'Pool of Gold' });
    expect(within(pool).getByText('₹10')).toBeInTheDocument();
    expect(within(pool).getByText('70%')).toBeInTheDocument();
    expect(within(pool).getByText('690')).toBeInTheDocument();
    expect(screen.getByText(/No cards yet — this club blocks switch-on/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Cards' })).toHaveAttribute('aria-current', 'page');
  });

  it('CP2 form check lists every problem and sends nothing', async () => {
    render(<CardsPage />);
    await screen.findByText('Create cards');
    fireEvent.change(screen.getByLabelText('Denomination (₹)'), { target: { value: '10.5' } });
    fireEvent.change(screen.getByLabelText('Number of cards'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review & create' }));
    expect(await screen.findByText(/Line 1: choose a club; denomination must be whole rupees; number of cards must be a whole number/)).toBeInTheDocument();
    expect(posts(BASE)).toHaveLength(0);
  });

  it('CP3 review shows totals; create posts the lines and reloads', async () => {
    routes.unshift((u, i) =>
      u === BASE && i?.method === 'POST'
        ? ok({ batchId: 'b9', source: 'FORM', cardCount: 1000, totalPaise: '5000000', lines: [], clubsLocked: ['Silver'] })
        : undefined,
    );
    render(<CardsPage />);
    await screen.findByText('Create cards');
    fireEvent.change(screen.getByLabelText('Club'), { target: { value: 'k2' } });
    fireEvent.change(screen.getByLabelText('Denomination (₹)'), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText('Number of cards'), { target: { value: '1,000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review & create' }));
    expect(await screen.findByText(/Total: 1,000 cards worth ₹50,000/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create 1,000 cards' }));
    expect(await screen.findByText(/Created 1,000 cards worth ₹50,000\. Club identity is now locked for: Silver\./)).toBeInTheDocument();
    expect(JSON.parse(posts(BASE)[0][1]!.body as string)).toEqual({ lines: [{ clubId: 'k2', amountRupees: 50, count: 1000 }] });
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u, i]) => u === BASE && !(i as RequestInit | undefined)?.method).length).toBe(2));
  });

  it('CP4 a server refusal lists every reason', async () => {
    routes.unshift((u, i) =>
      u === BASE && i?.method === 'POST'
        ? { status: 422, body: { success: false, error: 'Cards not created.', details: { problems: ['Reason A.', 'Reason B.'] } } }
        : undefined,
    );
    render(<CardsPage />);
    await screen.findByText('Create cards');
    fireEvent.change(screen.getByLabelText('Club'), { target: { value: 'k1' } });
    fireEvent.change(screen.getByLabelText('Denomination (₹)'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Number of cards'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review & create' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create 3 cards' }));
    expect(await screen.findByText('Reason A.')).toBeInTheDocument();
    expect(screen.getByText('Reason B.')).toBeInTheDocument();
  });

  it('CP5 Excel preview: rejected rows + blocking disable confirm; a clean preview confirms with the same file', async () => {
    const bad = {
      previewId: 'cpbad', fileName: 'c.xlsx', fileSha256: 'x', rowsInFile: 2, blankRows: 0,
      validRows: [{ rowNumber: 2, clubId: 'k1', clubName: 'Gold', amountPaise: '1000', count: 5 }],
      rejectedCount: 1, rejectedRows: [{ rowNumber: 3, club: 'Nope', denomination: '7.5', count: '0', reasons: ['Club "Nope" is not a club of this campaign', 'Denomination 7.5 is not a whole number of rupees'] }],
      rejectedRowsTruncated: false,
      totals: { cards: 5, valuePaise: '5000', perClub: [{ clubId: 'k1', clubName: 'Gold', cards: 5, valuePaise: '5000' }] },
      canConfirm: false, blocking: ['1 row(s) are rejected — fix them and upload again (the whole file is applied or nothing).'],
    };
    let previewReply: unknown = bad;
    routes.unshift((u, i) => (u === `${BASE}/upload` && i?.method === 'POST' ? ok(previewReply) : undefined));
    routes.unshift((u, i) =>
      u === `${BASE}/upload/cpgood/confirm` && i?.method === 'POST'
        ? ok({ batchId: 'b10', source: 'EXCEL', cardCount: 5, totalPaise: '5000', lines: [], clubsLocked: [] })
        : undefined,
    );
    render(<CardsPage />);
    await screen.findByText('Create cards from Excel');
    expect(screen.getByRole('link', { name: /Download template/ })).toHaveAttribute('href', `${BASE}/template`);
    const file = new File(['x'], 'c.xlsx');
    fireEvent.change(screen.getByLabelText('Cards file (.xlsx)'), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    expect(await screen.findByText(/Row 3 \(Nope, 7.5, 0\): Club "Nope" is not a club of this campaign; Denomination 7.5/)).toBeInTheDocument();
    expect(screen.getByText(/1 row\(s\) are rejected/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Confirm — create 5 cards/ })).toBeDisabled();

    previewReply = { ...bad, previewId: 'cpgood', rejectedCount: 0, rejectedRows: [], canConfirm: true, blocking: [] };
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    const confirm = await screen.findByRole('button', { name: /Confirm — create 5 cards worth ₹50/ });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    fireEvent.click(confirm);
    expect(await screen.findByText(/Created 5 cards worth ₹50 from the file\./)).toBeInTheDocument();
    const call = posts(`${BASE}/upload/cpgood/confirm`)[0];
    expect((call[1]!.body as FormData).get('file')).toBe(file);
  });

  it('CP6 batches: blocked batch says why; cancel needs a reason and posts it', async () => {
    routes.unshift((u, i) =>
      u === `${BASE}/batches/b2/cancel` && i?.method === 'POST'
        ? ok({ batchId: 'b2', cardsDeleted: 10, totalPaise: '50000', clubsWithoutCards: [], cancelledAt: '2026-11-30T08:00:00.000Z', reason: 'typo in count' })
        : undefined,
    );
    render(<CardsPage />);
    expect(await screen.findByText('12 of its cards are already issued to outlets.')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Cancel batch' });
    expect(buttons[0]).toBeDisabled();
    fireEvent.click(buttons[1]);
    const dialog = await screen.findByRole('dialog');
    const go = within(dialog).getByRole('button', { name: 'Cancel batch' });
    expect(go).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Reason (required)'), { target: { value: 'typo in count' } });
    expect(go).not.toBeDisabled();
    fireEvent.click(go);
    expect(await screen.findByText(/Batch cancelled — 10 cards removed from the pool\./)).toBeInTheDocument();
    expect(JSON.parse(posts(`${BASE}/batches/b2/cancel`)[0][1]!.body as string)).toEqual({ reason: 'typo in count' });
  });

  it('CP7 gone live: every open batch shows the gone-live reason and its Cancel is disabled; the rule is stated up front', async () => {
    const GONE = "This campaign has gone live — batches can't be cancelled; add cards instead.";
    const s = summary();
    routes.unshift((u, i) =>
      u === BASE && (!i?.method || i.method === 'GET')
        ? ok({ ...s, batches: s.batches.map((b) => ({ ...b, cancellable: false, cancelBlockers: [GONE] })) })
        : undefined,
    );
    render(<CardsPage />);
    expect(await screen.findAllByText(GONE)).toHaveLength(2);
    for (const b of screen.getAllByRole('button', { name: 'Cancel batch' })) expect(b).toBeDisabled();
    expect(screen.getByText(/can be cancelled only until the campaign is first switched on/)).toBeInTheDocument();
  });
});
