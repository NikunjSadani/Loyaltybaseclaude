/// <reference types="vitest/globals" />
/**
 * Scratch setup — "Measure outlets by" (owner 2026-12-17, Pladis).
 * SM1 create: Cases is the default; choosing Purchase value (₹) sends measure VALUE_INR
 * SM2 edit: an unchanged measure is not sent; a change is
 * SM3 locked (cards exist): both choices disabled with the reason
 * SM4 a 409 from the server (cards exist) is shown in the server's words
 * SM4b a measure change over existing clubs warns under the radio and needs an explicit confirm; a refused save
 *      reloads the campaign so the radio shows the server's measure (the refusal stays on screen)
 * SM5 clubs: a VALUE_INR campaign labels thresholds in ₹, prefills them en-IN grouped (no ₹) and sends the typed text
 * SM5b clubs: an empty / badly grouped ₹ minimum is refused next to its box — never sent as 0 / NaN
 * SM6 clubs: a CASES campaign keeps the old labels
 * Run: npx vitest run src/app/scratch/setup/campaigns/__tests__/setup-measure.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useParams: () => ({ campaignId: 'c1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/scratch/setup/campaigns/c1',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

import { CampaignForm } from '../_components/campaign-form';
import CampaignDetailPage from '../[campaignId]/page';
import ClubsPage from '../../clubs/[campaignId]/page';
import type { CampaignInput, ScratchCampaign } from '@/lib/scratch/setup';

const campaign = {
  id: 'c1', code: 'PL25', name: 'Pladis 25', startsAt: '2026-11-30T18:30:00.000Z', endsAt: '2026-12-31T18:29:59.999Z',
  redemptionOn: false, liveState: 'SWITCHED_OFF', outletIdPattern: null, outletIdMinLen: null, outletIdMaxLen: null,
  outletIdFormatText: 'any outlet ID up to 40 characters', cardPrefix: 'PL', settings: {}, createdAt: '', updatedAt: '',
} as ScratchCampaign;
const club = (over: Record<string, unknown> = {}) => ({
  id: 'k1', name: 'Silver', sortOrder: 1, minCases: '100000', capPerOutlet: 3, hasCards: false, cardCount: 0, lockedFields: [],
  bands: [{ id: 'b1', minCases: '100000', cards: 1 }, { id: 'b2', minCases: '250000.5', cards: 2 }], ...over,
});
const detail = (over: Record<string, unknown> = {}) => ({
  campaign,
  clubs: [club()],
  cardsExist: false,
  readiness: { gaps: [], warnings: [], linkPrefix: 'https://x.gifsy.in/sc/' },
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

beforeEach(() => {
  routes = [];
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

const fillCreate = () => {
  fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'Pladis' } });
  fireEvent.change(screen.getByLabelText('Campaign code'), { target: { value: 'PL25' } });
  fireEvent.change(screen.getByLabelText('Start date (IST)'), { target: { value: '2026-12-01' } });
  fireEvent.change(screen.getByLabelText('End date (IST, inclusive)'), { target: { value: '2026-12-31' } });
  fireEvent.change(screen.getByLabelText('Card-number prefix'), { target: { value: 'PL' } });
};

describe('campaign form — Measure outlets by', () => {
  it('SM1 create: Cases is the default; choosing Purchase value (₹) sends VALUE_INR', () => {
    const onSubmit = vi.fn<(i: CampaignInput) => void>();
    render(<CampaignForm submitLabel="Create" busy={false} onSubmit={onSubmit} />);
    expect(screen.getByRole('radio', { name: 'Cases' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Purchase value (₹)' })).not.toBeChecked();
    fillCreate();
    fireEvent.click(screen.getByRole('radio', { name: 'Purchase value (₹)' }));
    expect(screen.getByText(/club minimums and bands are in ₹/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ measure: 'VALUE_INR' }));
  });

  it('SM1b create without touching it sends CASES', () => {
    const onSubmit = vi.fn<(i: CampaignInput) => void>();
    render(<CampaignForm submitLabel="Create" busy={false} onSubmit={onSubmit} />);
    fillCreate();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ measure: 'CASES' }));
  });

  it('SM2 edit: an unchanged measure is not sent; a change is', () => {
    const onSubmit = vi.fn<(i: CampaignInput) => void>();
    const { unmount } = render(<CampaignForm initial={{ ...campaign, measure: 'VALUE_INR' }} submitLabel="Save" busy={false} onSubmit={onSubmit} />);
    expect(screen.getByRole('radio', { name: 'Purchase value (₹)' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('measure');
    unmount();
    render(<CampaignForm initial={campaign} submitLabel="Save" busy={false} onSubmit={onSubmit} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Purchase value (₹)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit.mock.calls[1][0]).toHaveProperty('measure', 'VALUE_INR');
  });

  it('SM3 locked: both choices disabled with the reason', () => {
    render(<CampaignForm initial={campaign} cardsExist measureLocked submitLabel="Save" busy={false} onSubmit={vi.fn()} />);
    expect(screen.getByRole('radio', { name: 'Cases' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'Purchase value (₹)' })).toBeDisabled();
    expect(screen.getByText(/Locked — cards exist in this campaign, so the measure can no longer change\./)).toBeInTheDocument();
  });

  it('SM3b the detail page locks it from the server flag (measureLocked)', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail({ measureLocked: true })) : undefined));
    render(<CampaignDetailPage />);
    expect(await screen.findByRole('radio', { name: 'Cases' })).toBeDisabled();
  });

  it('SM4 a 409 refusal is shown in the server\'s words', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    routes.push((u, i) =>
      u === '/api/scratch/setup/campaigns/c1' && i?.method === 'PATCH'
        ? { status: 409, body: { success: false, error: 'The measure cannot change — cards already exist in this campaign.' } }
        : undefined,
    );
    render(<CampaignDetailPage />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Purchase value (₹)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, change the measure and save' }));
    expect(await screen.findByText('The measure cannot change — cards already exist in this campaign.')).toBeInTheDocument();
    const patch = fetchMock.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH');
    expect(JSON.parse(String((patch?.[1] as RequestInit).body))).toHaveProperty('measure', 'VALUE_INR');
  });
});

describe('campaign form — changing the measure over existing clubs', () => {
  it('SM4b warns under the radio before saving, needs an explicit confirm; Cancel sends nothing', async () => {
    const onSubmit = vi.fn<(i: CampaignInput) => void>();
    render(<CampaignForm initial={campaign} clubCount={2} submitLabel="Save" busy={false} onSubmit={onSubmit} />);
    expect(screen.queryByTestId('measure-change-warning')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Purchase value (₹)' }));
    expect(screen.getByTestId('measure-change-warning')).toHaveTextContent(
      'The 2 existing clubs keep their minimum numbers, which will then be read as rupees — check every club and band minimum after saving.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, change the measure and save' }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ measure: 'VALUE_INR' }));
    // Back to the saved measure → no warning, no confirm.
    fireEvent.click(screen.getByRole('radio', { name: 'Cases' }));
    expect(screen.queryByTestId('measure-change-warning')).toBeNull();
  });

  it('SM4c no clubs → no warning, no confirm; the radio group is labelled by its legend only', () => {
    const onSubmit = vi.fn<(i: CampaignInput) => void>();
    render(<CampaignForm initial={campaign} clubCount={0} submitLabel="Save" busy={false} onSubmit={onSubmit} />);
    expect(screen.getByRole('group', { name: 'Measure outlets by' })).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Purchase value (₹)' }));
    expect(screen.queryByTestId('measure-change-warning')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ measure: 'VALUE_INR' }));
  });

  it('SM4d a refused measure change reloads the campaign: the radio shows the server again, the refusal stays', async () => {
    let gets = 0;
    routes.push((u, i) => {
      if (u !== '/api/scratch/setup/campaigns/c1' || i?.method) return undefined;
      gets++;
      return ok(detail({ measureLocked: gets > 1 }));
    });
    routes.push((u, i) =>
      u === '/api/scratch/setup/campaigns/c1' && i?.method === 'PATCH'
        ? { status: 409, body: { success: false, error: 'The measure cannot change — cards already exist in this campaign.' } }
        : undefined,
    );
    render(<CampaignDetailPage />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Purchase value (₹)' }));
    expect(screen.getByRole('radio', { name: 'Purchase value (₹)' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, change the measure and save' }));
    expect(await screen.findByText('The measure cannot change — cards already exist in this campaign.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Cases' })).toBeChecked());
    expect(screen.getByRole('radio', { name: 'Cases' })).toBeDisabled();
    expect(gets).toBe(2);
    expect(screen.getByText('The measure cannot change — cards already exist in this campaign.')).toBeInTheDocument();
  });
});

describe('clubs — thresholds follow the measure', () => {
  it('SM5 VALUE_INR: ₹ labels, grouped prefill (no ₹), the typed text is sent as typed', async () => {
    routes.push((u, i) =>
      u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail({ campaign: { ...campaign, measure: 'VALUE_INR' } })) : undefined,
    );
    routes.push((u, i) => (u === '/api/scratch/setup/clubs/k1/bands' && i?.method === 'POST' ? ok({ club: club(), warnings: [] }) : undefined));
    render(<ClubsPage />);
    expect(await screen.findByLabelText('Minimum purchase value (₹)', { selector: '#m-k1' })).toHaveValue('1,00,000');
    expect(screen.getAllByLabelText('From purchase value (₹)').map((e) => (e as HTMLInputElement).value)).toEqual(['1,00,000', '2,50,000.50']);
    expect(screen.getByLabelText('Minimum purchase value (₹)', { selector: '#nc-min' })).toHaveAttribute('inputmode', 'decimal');
    expect(screen.getByText(/Outlets with a purchase value of at least ₹1,00,000 \(up to the next club\) belong here\./)).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'From purchase value (₹)' })).toBeInTheDocument();
    expect(screen.getByTestId('clubs-measure-note')).toBeInTheDocument();
    expect(screen.queryByText(/cases/i)).toBeNull();
    fireEvent.change(screen.getByLabelText('New band from purchase value (₹)'), { target: { value: '₹ 3,00,000' } });
    fireEvent.change(screen.getByLabelText('New band cards'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /Add band/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => u === '/api/scratch/setup/clubs/k1/bands')).toBe(true));
    const post = fetchMock.mock.calls.find(([u]) => u === '/api/scratch/setup/clubs/k1/bands');
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toEqual({ minCases: '₹ 3,00,000', cards: 3 });
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove band' })[1]);
    expect(await screen.findByText(/The band from ₹2,50,000.50 → 2 cards is removed/)).toBeInTheDocument();
  });

  it('SM5b VALUE_INR: an empty / badly grouped minimum is refused next to its box and nothing is sent', async () => {
    routes.push((u, i) =>
      u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail({ campaign: { ...campaign, measure: 'VALUE_INR' } })) : undefined,
    );
    render(<ClubsPage />);
    const min = await screen.findByLabelText('Minimum purchase value (₹)', { selector: '#m-k1' });
    fireEvent.change(min, { target: { value: '1500,50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save club' }));
    expect(await screen.findByText('Enter the total purchase value in rupees (up to 2 decimals), e.g. 15,000.')).toBeInTheDocument();
    expect(min).toHaveAttribute('aria-invalid', 'true');
    // A band emptied → refused, never sent as 0.
    fireEvent.change(screen.getAllByLabelText('From purchase value (₹)')[0], { target: { value: '' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    expect(await screen.findByText('Enter the minimum purchase value in rupees (₹0 is allowed).')).toBeInTheDocument();
    // New club with no minimum → refused (the browser's `required` is bypassed by a direct submit).
    fireEvent.change(screen.getByLabelText('Name', { selector: '#nc-name' }), { target: { value: 'Gold' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Add a club' }));
    expect(await screen.findAllByText('Enter the minimum purchase value in rupees (₹0 is allowed).')).toHaveLength(2);
    expect(fetchMock.mock.calls.filter(([, i]) => (i as RequestInit | undefined)?.method).length).toBe(0);
  });

  it('SM5c VALUE_INR: ₹0 is allowed for a club minimum and sent as typed', async () => {
    routes.push((u, i) =>
      u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail({ campaign: { ...campaign, measure: 'VALUE_INR' } })) : undefined,
    );
    routes.push((u, i) => (u === '/api/scratch/setup/clubs/k1' && i?.method === 'PATCH' ? ok({ club: club(), warnings: [] }) : undefined));
    render(<ClubsPage />);
    const min = await screen.findByLabelText('Minimum purchase value (₹)', { selector: '#m-k1' });
    fireEvent.change(min, { target: { value: ' 0 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save club' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH')).toBe(true));
    const patch = fetchMock.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'PATCH');
    expect(JSON.parse(String((patch?.[1] as RequestInit).body))).toHaveProperty('minCases', '0');
  });

  it('SM6 CASES (no measure): the old labels and words', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail({ clubs: [club({ minCases: '10', bands: [{ id: 'b1', minCases: '10', cards: 1 }] })] })) : undefined));
    render(<ClubsPage />);
    expect(await screen.findByLabelText('Minimum cases', { selector: '#m-k1' })).toHaveAttribute('type', 'number');
    expect(screen.getByLabelText('Minimum cases', { selector: '#m-k1' })).toHaveValue(10);
    expect(screen.getByText('Outlets with at least 10 cases (up to the next club) belong here.')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'From cases' })).toBeInTheDocument();
    expect(screen.getByText('Clubs go in ascending cases. The first band starts at the club minimum.')).toBeInTheDocument();
    expect(screen.queryByTestId('clubs-measure-note')).toBeNull();
  });
});
