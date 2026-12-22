/// <reference types="vitest/globals" />
/**
 * KYC — Admin KYC list: Pending card ⟷ filter reconciliation + SLA-card removal.
 *
 * Regressions covered:
 *  - FIX B: the Pending stat CARD counted PENDING + UNDER_REVIEW ("awaiting review")
 *    but the LIST filter matched only exact PENDING, so the card showed N while the
 *    Pending view showed N-1 (e.g. 6 vs 5). Card and filter must reconcile to the
 *    same inclusive number. The page also now fetches limit=500 so nothing truncates.
 *  - FIX E: the "SLA Breached" stat card was removed (per-row SLA UI stays).
 *
 * PR1: fetch requests a high limit (no silent 20-row truncation)
 * PR2: Pending card counts PENDING + UNDER_REVIEW
 * PR3: clicking Pending shows exactly the same rows as the card count
 * PR4: "SLA Breached" card is gone
 */

import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { vi, describe, it, expect, afterEach } from 'vitest';
import KYCPage from '../page';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

// 1 exact-PENDING + 1 UNDER_REVIEW (both "awaiting review") + 1 APPROVED.
const MOCK_SUBMISSIONS = [
  {
    id: 'KYC001',
    status: 'PENDING_SO_APPROVAL', // → PENDING
    submittedAt: '2026-05-01T00:00:00.000Z',
    user: { id: 'u1', name: 'Rohit Verma', phone: '9820184321' },
    partner: { id: 'p1', businessName: 'Sharma General Store' },
    documents: [],
  },
  {
    id: 'KYC002',
    status: 'UNDER_REVIEW', // → UNDER_REVIEW (counted by Pending card)
    submittedAt: '2026-05-02T00:00:00.000Z',
    user: { id: 'u2', name: 'Sanjay Kumar', phone: '9811034021' },
    partner: { id: 'p2', businessName: 'Ramesh Traders' },
    documents: [],
  },
  {
    id: 'KYC003',
    status: 'APPROVED',
    submittedAt: '2026-04-28T00:00:00.000Z',
    user: { id: 'u3', name: 'Asha Rao', phone: '9800000000' },
    partner: { id: 'p3', businessName: 'Asha Mart' },
    documents: [],
  },
];

function mockFetchOk() {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: () =>
      Promise.resolve({
        success: true,
        data: {
          submissions: MOCK_SUBMISSIONS,
          pagination: { page: 1, limit: 500, total: 3, pages: 1 },
          statusCounts: {},
        },
      }),
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('KYC — Pending card ⟷ filter reconciliation', () => {
  it('PR1: fetches with a high limit so nothing is truncated', async () => {
    const fetchMock = mockFetchOk();
    render(<KYCPage />);
    await screen.findByText('Sharma General Store');
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain('/api/kyc');
    expect(url).toMatch(/limit=\d{3,}/); // e.g. limit=500
  });

  it('PR2: Pending card counts PENDING + UNDER_REVIEW (= 2)', async () => {
    mockFetchOk();
    render(<KYCPage />);
    const pendingCard = await screen.findByRole('button', { name: /Pending/i });
    // The big number lives in the same card button as the "Pending" label.
    expect(await within(pendingCard).findByText('2')).toBeInTheDocument();
  });

  it('PR3: clicking Pending shows the same rows as the card count', async () => {
    mockFetchOk();
    render(<KYCPage />);
    const pendingCard = await screen.findByRole('button', { name: /Pending/i });
    fireEvent.click(pendingCard);
    // Both awaiting-review outlets visible; the approved one hidden.
    expect(screen.getByText('Sharma General Store')).toBeInTheDocument();
    expect(screen.getByText('Ramesh Traders')).toBeInTheDocument();
    expect(screen.queryByText('Asha Mart')).not.toBeInTheDocument();
    // Footer count agrees with the card (2 shown).
    expect(screen.getByText(/showing 2 of 3/i)).toBeInTheDocument();
  });

  it('PR4: the "SLA Breached" card is removed', async () => {
    mockFetchOk();
    render(<KYCPage />);
    await screen.findByText('Sharma General Store');
    expect(screen.queryByText(/SLA Breached/i)).not.toBeInTheDocument();
  });
});

describe('KYC — "Pending — Gifsy" filter (awaiting Gifsy review)', () => {
  // One row at the GIFSY stage (raw PENDING_GIFSY → awaitingGifsy) + one FIELD-stage
  // pending + one approved. The Gifsy filter must show ONLY the PENDING_GIFSY row.
  const MIXED = [
    { id: 'G1', status: 'PENDING_GIFSY', submittedAt: '2026-05-01T00:00:00.000Z',
      user: { id: 'u1', name: 'A', phone: '9820184321' }, partner: { id: 'p1', businessName: 'Gifsy Stage Store' }, documents: [] },
    { id: 'F1', status: 'PENDING_SO_APPROVAL', submittedAt: '2026-05-02T00:00:00.000Z',
      user: { id: 'u2', name: 'B', phone: '9811034021' }, partner: { id: 'p2', businessName: 'Field Stage Store' }, documents: [] },
    { id: 'A1', status: 'APPROVED', submittedAt: '2026-04-28T00:00:00.000Z',
      user: { id: 'u3', name: 'C', phone: '9800000000' }, partner: { id: 'p3', businessName: 'Approved Store' }, documents: [] },
  ];
  function mockMixed() {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { submissions: MIXED, pagination: { page: 1, limit: 500, total: 3, pages: 1 }, statusCounts: {} } }),
    }));
  }

  it('shows the Gifsy-pending option with the live count and filters to only PENDING_GIFSY rows', async () => {
    mockMixed();
    render(<KYCPage />);
    await screen.findByText('Gifsy Stage Store');
    const statusSelect = await screen.findByDisplayValue('All Statuses') as HTMLSelectElement;
    // The option is labelled with the live awaiting-Gifsy count (1).
    expect(await within(statusSelect).findByText(/Pending — Gifsy \(1\)/)).toBeInTheDocument();
    fireEvent.change(statusSelect, { target: { value: 'AWAITING_GIFSY' } });
    // Only the Gifsy-stage row remains; field-pending + approved are hidden.
    expect(screen.getByText('Gifsy Stage Store')).toBeInTheDocument();
    expect(screen.queryByText('Field Stage Store')).not.toBeInTheDocument();
    expect(screen.queryByText('Approved Store')).not.toBeInTheDocument();
    expect(screen.getByText(/showing 1 of 3/i)).toBeInTheDocument();
  });
});

// "Follow the LIVE hierarchy" (owner 2026-12-22): a field-stage KYC with nobody live above the rep is shown LOUDLY,
// with the SERVER's full count (not the 500 loaded rows), one consistent text, a Hierarchy link and an exact filter.
describe('KYC — no active manager above the rep (live hierarchy)', () => {
  const TEXT = "No active manager above this rep. Fix it in Hierarchy: add a phone/name to their manager's position, or change who the rep reports to.";
  const row = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id, status: 'PENDING_SO_APPROVAL', submittedAt: '2026-05-01T00:00:00.000Z',
    user: { id: `u-${id}`, name: 'Rep', phone: '9820184321' }, partner: { id: `p-${id}`, businessName: name }, documents: [], ...extra,
  });
  function mockServer(rows: unknown[], noActiveApprover: number, filtered: unknown[] = []) {
    const fetchMock = vi.fn().mockImplementation((url: string) => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        success: true,
        data: url.includes('noActiveApprover=true')
          ? { submissions: filtered, pagination: { page: 1, limit: 500, total: filtered.length, pages: 1 }, statusCounts: {} }
          : { submissions: rows, pagination: { page: 1, limit: 500, total: rows.length, pages: 1 }, statusCounts: {}, ...(noActiveApprover ? { noActiveApprover } : {}) },
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('NA1: the banner uses the SERVER count (7, beyond the loaded rows) + the one text + a Hierarchy link; flagged rows carry the text', async () => {
    mockServer([row('N1', 'Orphan Store', { noActiveApprover: true, awaitingMessage: TEXT }), row('N2', 'Normal Store')], 7);
    render(<KYCPage />);
    await screen.findByText('Orphan Store');
    const banner = screen.getByTestId('kyc-no-approver-banner');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveTextContent(`7 KYCs waiting: ${TEXT}`);
    expect(within(banner).getByRole('link', { name: /Employee Hierarchy/i })).toHaveAttribute('href', '/admin/hierarchy');
    const tags = screen.getAllByTestId('kyc-row-no-approver');
    expect(tags).toHaveLength(1);
    expect(tags[0]).toHaveTextContent(TEXT);
  });

  it('NA2: the "No active manager" filter lists EXACTLY the server\'s no-approver KYCs (a separate exact read)', async () => {
    const fetchMock = mockServer(
      [row('N1', 'Orphan Store', { noActiveApprover: true }), row('N2', 'Normal Store')],
      2,
      [row('N1', 'Orphan Store', { noActiveApprover: true }), row('N9', 'Orphan Beyond 500', { noActiveApprover: true })],
    );
    render(<KYCPage />);
    await screen.findByText('Orphan Store');
    fireEvent.click(within(screen.getByTestId('kyc-no-approver-banner')).getByRole('button', { name: /Show them/i }));
    expect(await screen.findByText('Orphan Beyond 500')).toBeInTheDocument();
    expect(screen.queryByText('Normal Store')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('noActiveApprover=true'))).toBe(true);
  });

  it('NA3: none → no banner', async () => {
    mockServer([row('N2', 'Normal Store')], 0);
    render(<KYCPage />);
    await screen.findByText('Normal Store');
    expect(screen.queryByTestId('kyc-no-approver-banner')).not.toBeInTheDocument();
  });
});
