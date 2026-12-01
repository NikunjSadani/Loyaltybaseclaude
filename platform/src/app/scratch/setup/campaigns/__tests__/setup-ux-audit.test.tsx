/// <reference types="vitest/globals" />
/**
 * Scratch setup — UI/UX audit fixes: templates default to the outlet page's own gradient (and do not save it unless
 * changed) + a contrast warning; clubs keep other clubs' unsaved edits on save and confirm band deletes; campaign
 * detail shows reload errors; human IST dates on the list; the Outlets tab keeps the campaign; plain pattern help.
 * Run: npx vitest run src/app/scratch/setup/campaigns/__tests__/setup-ux-audit.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';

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

import CampaignDetailPage from '../[campaignId]/page';
import CampaignsPage from '../page';
import ClubsPage from '../../clubs/[campaignId]/page';
import TemplatesPage from '../../templates/[campaignId]/page';

const campaign = {
  id: 'c1', code: 'PL25', name: 'Pladis 25', startsAt: '2026-11-30T18:30:00.000Z', endsAt: '2026-12-31T18:29:59.999Z',
  redemptionOn: false, liveState: 'SWITCHED_OFF', outletIdPattern: null, outletIdMinLen: null, outletIdMaxLen: null,
  outletIdFormatText: 'any outlet ID', cardPrefix: 'PL', settings: {}, createdAt: '', updatedAt: '',
};
const club = (over: Record<string, unknown> = {}) => ({
  id: 'k1', name: 'Silver', sortOrder: 1, minCases: '10', capPerOutlet: 3, hasCards: false, cardCount: 0, lockedFields: [],
  bands: [{ id: 'b1', minCases: '10', cards: 1 }, { id: 'b2', minCases: '20', cards: 2 }], ...over,
});
const detail = (over: Record<string, unknown> = {}) => ({
  campaign,
  clubs: [club()],
  cardsExist: false,
  readiness: { gaps: [], warnings: [], linkPrefix: 'https://pladisindia.gifsy.in/sc/' },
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
const patchBody = () => JSON.parse(String((fetchMock.mock.calls.find((c) => c[1]?.method === 'PATCH')![1] as RequestInit).body));

beforeEach(() => {
  routes = [];
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

describe('templates & look — gradient', () => {
  // Changed 2026-12-01 (staging walkthrough): the default IS saved — switch-on readiness requires a saved
  // gradient, so leaving it out made "keep the default colours" impossible to switch on.
  it('no saved gradient ⇒ the outlet page default is shown and saved as-is', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && i?.method === 'PATCH' ? ok(campaign) : undefined));
    render(<TemplatesPage />);
    const from = (await screen.findByLabelText('Gradient from')) as HTMLInputElement;
    expect(from.value.toUpperCase()).toBe('#F8BBD0');
    expect((screen.getByLabelText('Gradient to') as HTMLInputElement).value.toUpperCase()).toBe('#D1C4E9');
    expect(screen.queryByTestId('gradient-contrast-warning')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Save templates/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'PATCH')).toBe(true));
    expect(patchBody().settings.gradient).toEqual({ from: '#F8BBD0', to: '#D1C4E9' });
  });

  it('a changed gradient is saved; a hard-to-read one is warned about', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && i?.method === 'PATCH' ? ok(campaign) : undefined));
    render(<TemplatesPage />);
    fireEvent.change(await screen.findByLabelText('Gradient from'), { target: { value: '#e53935' } });
    fireEvent.change(screen.getByLabelText('Gradient to'), { target: { value: '#8e24aa' } });
    expect(screen.getByTestId('gradient-contrast-warning')).toHaveTextContent(/hard to read/i);
    fireEvent.click(screen.getByRole('button', { name: /Save templates/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'PATCH')).toBe(true));
    expect(patchBody().settings.gradient).toEqual({ from: '#e53935', to: '#8e24aa' });
  });

  it('a saved gradient is kept on save', async () => {
    const saved = { ...campaign, settings: { gradient: { from: '#FFD54F', to: '#FF8A65' } } };
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail({ campaign: saved })) : undefined));
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && i?.method === 'PATCH' ? ok(saved) : undefined));
    render(<TemplatesPage />);
    await screen.findByLabelText('Gradient from');
    fireEvent.click(screen.getByRole('button', { name: /Save templates/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'PATCH')).toBe(true));
    expect(patchBody().settings.gradient.from.toUpperCase()).toBe('#FFD54F');
  });
});

describe('clubs — no global remount, confirmed deletes', () => {
  it("saving one club keeps another club's unsaved edits", async () => {
    const two = detail({ clubs: [club(), club({ id: 'k2', name: 'Gold', sortOrder: 2, minCases: '50', bands: [{ id: 'b3', minCases: '50', cards: 3 }] })] });
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(two) : undefined));
    routes.push((u, i) => (u === '/api/scratch/setup/clubs/k1' && i?.method === 'PATCH' ? ok({ club: club(), warnings: [] }) : undefined));
    render(<ClubsPage />);
    const goldName = (await screen.findByLabelText('Name', { selector: '#n-k2' })) as HTMLInputElement;
    fireEvent.change(goldName, { target: { value: 'Gold Plus' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save club' })[0]);
    expect(await screen.findByText('Club "Silver" saved.')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.filter((c) => c[0] === '/api/scratch/setup/campaigns/c1').length).toBe(2));
    expect((screen.getByLabelText('Name', { selector: '#n-k2' }) as HTMLInputElement).value).toBe('Gold Plus');
  });

  it('removing a band asks first; Cancel sends nothing', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    routes.push((u, i) => (u === '/api/scratch/setup/bands/b2' && i?.method === 'DELETE' ? ok({ club: club(), warnings: [] }) : undefined));
    render(<ClubsPage />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Remove band' }))[1]);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/20 cases/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove band' })[1]);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /yes, remove the band/i }));
    expect(await screen.findByText('Band removed.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some((c) => c[0] === '/api/scratch/setup/bands/b2' && c[1]?.method === 'DELETE')).toBe(true);
  });
});

describe('campaign detail / list / tabs', () => {
  it('a failed reload after a save is shown, not swallowed', async () => {
    let reads = 0;
    routes.push((u, i) => {
      if (u !== '/api/scratch/setup/campaigns/c1' || i?.method) return undefined;
      reads++;
      return reads === 1 ? ok(detail()) : { status: 503, body: { success: false, error: 'Service unavailable — try again.' } };
    });
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && i?.method === 'PATCH' ? ok(campaign) : undefined));
    render(<CampaignDetailPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save details' }));
    expect(await screen.findByText(/couldn't refresh this campaign/i)).toBeInTheDocument();
    expect(screen.getByText('Service unavailable — try again.')).toBeInTheDocument();
  });

  it('the Outlets tab keeps the campaign; the pattern help is plain words', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    render(<CampaignDetailPage />);
    expect(await screen.findByRole('link', { name: 'Outlets' })).toHaveAttribute('href', '/scratch/setup/outlets?campaign=c1');
    expect(screen.queryByText(/\^ or \$/)).toBeNull();
    expect(screen.getByLabelText('Outlet-ID pattern')).toBeInTheDocument();
  });

  it('campaign list dates are human IST dates', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns' && !i?.method ? ok([{ ...campaign, clubCount: 1, cardCount: 12000 }]) : undefined));
    render(<CampaignsPage />);
    expect(await screen.findByText(/1 Dec 2026 to 31 Dec 2026 \(IST\)/)).toBeInTheDocument();
    expect(screen.getByText(/12,000 card/)).toBeInTheDocument();
  });
});
