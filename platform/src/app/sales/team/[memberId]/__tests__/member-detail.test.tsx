/**
 * Member drill-down (/sales/team/[memberId]) — real data via fetch mocks.
 *
 * Replaces the mock-era AC1–AC3 (asserted "Meena Joshi" / "EMP-2024-0063" from retired
 * in-page fake data). The route is now the shared TeamViewScreen drill-down (GET
 * /api/sales/team-view?memberId=…); a leaf member's outlets live on
 * /sales/team/[memberId]/outlets, whose cards deep-link to the KYC.
 *
 * MD1: the drill-down requests the team view for THIS memberId and titles the page with the member
 * MD2: each downline row shows its employee ID (+ phone), never the internal CUID
 * MD3: a member WITH a team drills to /sales/team/{id}; a leaf opens /sales/team/{id}/outlets
 * MD4: on the leaf's outlets page each outlet card links to its KYC
 *      (/sales/kyc/{kycId}, or the new-KYC wizard when there is no submission yet)
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
  useParams: () => ({ memberId: 'so-1' }),
  usePathname: () => '/sales/team/so-1',
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    <a href={href} {...props}>{children}</a>,
}));

import MemberTeamPage from '../page';
import MemberOutletsPage from '../outlets/page';

const fetchMock = vi.fn();

function json(body: unknown) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
}

const TEAM_VIEW = {
  success: true,
  data: {
    mode: 'OVERVIEW',
    member: { id: 'so-1', name: 'Rita Sen', roleLabel: 'SO' },
    kpis: [{ code: 'PRIMARY_SALES', label: 'Primary Sales' }],
    summary: { outlets: 5, kycDone: 3, kycPending: 2, avgScore: 70 },
    members: [
      {
        id: 'cmqp6qtu3007x01s6dbz4aisb', employeeCode: 'ISR-M0100', name: 'Anil Sharma',
        mobile: '9900000011', roleLabel: 'XSR', teamSize: 0,
        outlets: 3, kycDone: 2, kycPending: 1, kpiPercents: { PRIMARY_SALES: 60 }, score: 60,
      },
      {
        id: 'cmqp6qtu3007x01s6dbz4lead1', employeeCode: 'TL-0007', name: 'Kiran Rao',
        mobile: '9900000022', roleLabel: 'Team Lead', teamSize: 2,
        outlets: 2, kycDone: 1, kycPending: 1, kpiPercents: { PRIMARY_SALES: 80 }, score: 80,
      },
    ],
    filterOptions: { outletTypes: [], programs: [], kpis: [{ code: 'PRIMARY_SALES', label: 'Primary Sales' }] },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  localStorage.setItem('token', 't');
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('Member drill-down (/sales/team/[memberId])', () => {
  beforeEach(() => {
    fetchMock.mockImplementation((url: string) =>
      String(url).includes('/api/sales/team-view') ? json(TEAM_VIEW) : json({ success: true, data: {} }));
  });

  it('MD1: requests the team view for this memberId and titles the page with the member', async () => {
    render(<MemberTeamPage />);
    expect(await screen.findByRole('heading', { name: 'Rita Sen' })).toBeInTheDocument();
    expect(screen.getByText("SO's team")).toBeInTheDocument();
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('/api/sales/team-view') && u.includes('memberId=so-1'))).toBe(true);
  });

  it('MD2: each downline row shows the employee ID + phone, never the CUID', async () => {
    render(<MemberTeamPage />);
    expect(await screen.findByText('Anil Sharma')).toBeInTheDocument();
    expect(screen.getByText('XSR · ISR-M0100 · 9900000011')).toBeInTheDocument();
    expect(screen.getByText('Team Lead · TL-0007 · 9900000022')).toBeInTheDocument();
    expect(screen.queryByText(/cmqp6qtu3007x01s6dbz4/)).not.toBeInTheDocument();
  });

  it('MD3: a member with a team drills into their team; a leaf opens their outlets', async () => {
    render(<MemberTeamPage />);
    const leaf = (await screen.findByText('Anil Sharma')).closest('a');
    const lead = screen.getByText('Kiran Rao').closest('a');
    expect(leaf).toHaveAttribute('href', '/sales/team/cmqp6qtu3007x01s6dbz4aisb/outlets');
    expect(lead).toHaveAttribute('href', '/sales/team/cmqp6qtu3007x01s6dbz4lead1');
  });
});

describe("Leaf member's outlets (/sales/team/[memberId]/outlets) — outlet cards link to the KYC", () => {
  const MEMBER = { success: true, data: { member: { name: 'Anil Sharma', role: 'XSR', roleLabel: 'XSR', territory: 'West' } } };
  const OUTLETS = {
    success: true,
    data: {
      outlets: [
        { id: 'o-approved', kycId: 'kyc-1', outletCode: 'OUT-001', name: 'Verma Traders', location: 'Mumbai', type: 'SSS', kycStatus: 'APPROVED', beat: 'B1' },
        { id: 'o-fresh', kycId: '', outletCode: 'OUT-002', name: 'Patel Kirana', location: 'Mumbai', type: 'SSS', kycStatus: 'NOT_STARTED', beat: 'B1' },
      ],
    },
  };
  const TARGETS = {
    success: true,
    data: {
      kpiColumns: [{ code: 'PRIMARY', name: 'Primary', unit: 'cs', isPrimary: true }],
      rows: [
        { outletCode: 'OUT-001', kpis: { PRIMARY: { target: 100, achieved: 90, pace: null } } },
        { outletCode: 'OUT-002', kpis: { PRIMARY: { target: 50, achieved: 25, pace: null } } },
      ],
    },
  };

  beforeEach(() => {
    // Cards view (< 768 px) — the card is the KYC link.
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 375 });
    fetchMock.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('/outlet-targets')) return json(TARGETS);
      if (u.includes('/outlets')) return json(OUTLETS);
      return json(MEMBER);
    });
  });
  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
  });

  it('MD4: an outlet with a submission links to /sales/kyc/{kycId}; one without starts the wizard for that outlet', async () => {
    render(<MemberOutletsPage />);
    const approved = (await screen.findByText('Verma Traders')).closest('a');
    const fresh = screen.getByText('Patel Kirana').closest('a');
    expect(approved).toHaveAttribute('href', '/sales/kyc/kyc-1');
    expect(fresh).toHaveAttribute('href', '/sales/kyc/new?outletId=o-fresh');
  });
});
