/// <reference types="vitest/globals" />
/**
 * Scratch setup pages (WP-W1).
 * SP1 campaign detail lists EVERY switch-on gap + warning and the link prefix
 * SP2 a refused switch-on lists every reason the server gave (loud, never a toast-only failure)
 * SP3 clubs: a club with cards has name / sort order / minimum cases disabled; cap stays editable
 * SP4 clubs: lowering the cap lists outlets already over it
 * SP5 templates: save sends the whole settings object with the link prefix chosen
 * SP6 campaign list renders and create refusal lists every problem
 * SP7 every successful setup change re-reads /scratch/me (portal pages never stale); refusals don't
 * SP8 the ENDED badge looks the same on the list and the detail page
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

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
import { DEFAULT_GRADIENT } from '@/app/sc/[token]/theme';
import { ScratchMeContext } from '@/lib/scratch/me';

const campaign = {
  id: 'c1', code: 'PL25', name: 'Pladis 25', startsAt: '2026-11-30T18:30:00.000Z', endsAt: '2026-12-31T18:29:59.999Z',
  redemptionOn: false, liveState: 'SWITCHED_OFF', outletIdPattern: null, outletIdMinLen: null, outletIdMaxLen: null,
  outletIdFormatText: 'any outlet ID up to 40 characters', cardPrefix: 'PL', settings: {}, createdAt: '', updatedAt: '',
};
const club = (over: Record<string, unknown> = {}) => ({
  id: 'k1', name: 'Silver', sortOrder: 1, minCases: '10', capPerOutlet: 3, hasCards: false, cardCount: 0, lockedFields: [],
  bands: [{ id: 'b1', minCases: '10', cards: 1 }, { id: 'b2', minCases: '20', cards: 2 }], ...over,
});
const detail = (over: Record<string, unknown> = {}) => ({
  campaign,
  clubs: [club()],
  cardsExist: false,
  readiness: { gaps: ['OTP template is not set (the outlet OTP needs its own template).', 'Club "Silver" has no cards yet — create its cards first.'], warnings: ['WhatsApp approved message template is not set — that message cannot be sent until it is.'], linkPrefix: 'https://pladisindia.gifsy.in/sc/' },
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

describe('campaign detail', () => {
  it('SP1 lists every gap, warning and the link prefix', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    render(<CampaignDetailPage />);
    expect(await screen.findByText(/Not ready to switch on \(2\)/)).toBeInTheDocument();
    expect(screen.getByText(/OTP template is not set/)).toBeInTheDocument();
    expect(screen.getByText(/has no cards yet/)).toBeInTheDocument();
    expect(screen.getByText(/approved message template is not set/)).toBeInTheDocument();
    expect(screen.getAllByText('https://pladisindia.gifsy.in/sc/').length).toBeGreaterThan(0);
  });

  it('SP2 a refused switch-on lists every reason', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    routes.push((u, i) =>
      u === '/api/scratch/setup/campaigns/c1/switch' && i?.method === 'POST'
        ? { status: 422, body: { success: false, error: 'Campaign not switched on.', details: { problems: ['Reason one.', 'Reason two.'] } } }
        : undefined,
    );
    render(<CampaignDetailPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch on' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, switch on' }));
    expect(await screen.findByText('Reason one.')).toBeInTheDocument();
    expect(screen.getByText('Reason two.')).toBeInTheDocument();
  });
});

describe('clubs', () => {
  it('SP3 locked identity fields once a club has cards; cap stays editable', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail({ clubs: [club({ hasCards: true, cardCount: 500 })] })) : undefined));
    render(<ClubsPage />);
    expect(await screen.findByText(/500 cards — identity locked/)).toBeInTheDocument();
    expect(screen.getByLabelText('Name', { selector: '#n-k1' })).toBeDisabled();
    expect(screen.getByLabelText('Minimum cases', { selector: '#m-k1' })).toBeDisabled();
    expect(screen.getByLabelText('Cap per outlet (1–6)', { selector: '#c-k1' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: /Delete club/ })).toBeDisabled();
  });

  it('SP3b phones: the bands table scrolls inside its own overflow-x-auto wrapper', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    render(<ClubsPage />);
    const table = await screen.findByRole('table', { name: 'Bands of Silver' });
    expect(table.parentElement).toBe(screen.getByTestId('bands-scroll-k1'));
    expect(table.parentElement!.className).toMatch(/overflow-x-auto/);
  });

  it('SP4 lowering the cap lists outlets already over it', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail({ clubs: [club({ hasCards: true, cardCount: 9 })] })) : undefined));
    routes.push((u, i) =>
      u === '/api/scratch/setup/clubs/k1' && i?.method === 'PATCH'
        ? ok({ club: club(), warnings: [], outletsOverCap: [{ outletCode: 'OUT1', cardsIssued: 3 }] })
        : undefined,
    );
    render(<ClubsPage />);
    const cap = await screen.findByLabelText('Cap per outlet (1–6)', { selector: '#c-k1' });
    fireEvent.change(cap, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save club' }));
    expect(await screen.findByText(/OUT1 \(3\)/)).toBeInTheDocument();
    const body = JSON.parse(String((fetchMock.mock.calls.find((c) => c[1]?.method === 'PATCH')![1] as RequestInit).body));
    expect(body).toEqual({ capPerOutlet: 2 });
  });
});

describe('templates', () => {
  it('SP5 saves the whole settings object', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && i?.method === 'PATCH' ? ok(campaign) : undefined));
    render(<TemplatesPage />);
    fireEvent.change(await screen.findByLabelText('MSG91 OTP template id'), { target: { value: 'otp-1' } });
    fireEvent.change(screen.getByLabelText('Template name', { selector: '#wa-link-name' }), { target: { value: 'scratch_link' } });
    fireEvent.change(screen.getByLabelText('Variables, in order (comma separated)', { selector: '#wa-link-vars' }), { target: { value: 'outletName, link' } });
    fireEvent.change(screen.getByLabelText('MSG91 SMS template id'), { target: { value: 'sms-1' } });
    fireEvent.click(screen.getByRole('button', { name: /Use this environment/ }));
    fireEvent.change(screen.getByLabelText(/Variables \(DLT name=value/), { target: { value: 'var1=link' } });
    fireEvent.click(screen.getByRole('button', { name: /Save templates/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'PATCH')).toBe(true));
    const body = JSON.parse(String((fetchMock.mock.calls.find((c) => c[1]?.method === 'PATCH')![1] as RequestInit).body));
    expect(body.settings.otp).toEqual({ msg91TemplateId: 'otp-1' });
    expect(body.settings.whatsapp.link).toEqual({ templateName: 'scratch_link', bodyVars: ['outletName', 'link'] });
    expect(body.settings.sms.link).toEqual({ dltTemplateId: 'sms-1', registeredUrlPrefix: 'https://pladisindia.gifsy.in/sc/', vars: { var1: 'link' } });
    expect(await screen.findByText('Templates and look saved.')).toBeInTheDocument();
  });

  it('SP5c template sections are in plain words — no internal "(Phase 1b)" tags', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    render(<TemplatesPage />);
    await screen.findByLabelText('MSG91 OTP template id');
    expect(screen.getByText('Approved message (sent once head office approves the cards)')).toBeInTheDocument();
    expect(screen.getByText('Credited message (sent once the payment is made)')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Phase 1[ab]/);
  });

  it('SP5b saves the untouched default gradient (switch-on needs a saved gradient — staging 2026-12-01)', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && i?.method === 'PATCH' ? ok(campaign) : undefined));
    render(<TemplatesPage />);
    await screen.findByLabelText('MSG91 OTP template id');
    fireEvent.click(screen.getByRole('button', { name: /Save templates/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'PATCH')).toBe(true));
    const body = JSON.parse(String((fetchMock.mock.calls.find((c) => c[1]?.method === 'PATCH')![1] as RequestInit).body));
    expect(body.settings.gradient).toEqual(DEFAULT_GRADIENT);
  });
});

describe('campaign list', () => {
  it('SP6 renders and a refused create lists every problem', async () => {
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns' && !i?.method ? ok([{ ...campaign, clubCount: 1, cardCount: 0 }]) : undefined));
    routes.push((u, i) =>
      u === '/api/scratch/setup/campaigns' && i?.method === 'POST'
        ? { status: 422, body: { success: false, error: 'x', details: { problems: ['Problem A.', 'Problem B.'] } } }
        : undefined,
    );
    render(<CampaignsPage />);
    expect(await screen.findByText(/Pladis 25/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /New campaign/ }));
    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'X' } });
    fireEvent.change(screen.getByLabelText('Campaign code'), { target: { value: 'PL26' } });
    fireEvent.change(screen.getByLabelText('Start date (IST)'), { target: { value: '2026-12-01' } });
    fireEvent.change(screen.getByLabelText('End date (IST, inclusive)'), { target: { value: '2026-12-31' } });
    fireEvent.change(screen.getByLabelText('Card-number prefix'), { target: { value: 'PL' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create campaign' }));
    expect(await screen.findByText('Problem A.')).toBeInTheDocument();
    expect(screen.getByText('Problem B.')).toBeInTheDocument();
  });
});

/** The portal shell's /me handle with a spy refresh — what the setup pages see inside /scratch. */
const withMe = (ui: React.ReactElement, refresh: () => Promise<void>) => (
  <ScratchMeContext.Provider value={{ status: 'loading', retry: () => undefined, refresh }}>{ui}</ScratchMeContext.Provider>
);
const fillCreate = () => {
  fireEvent.click(screen.getByRole('button', { name: /New campaign/ }));
  fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'X' } });
  fireEvent.change(screen.getByLabelText('Campaign code'), { target: { value: 'PL26' } });
  fireEvent.change(screen.getByLabelText('Start date (IST)'), { target: { value: '2026-12-01' } });
  fireEvent.change(screen.getByLabelText('End date (IST, inclusive)'), { target: { value: '2026-12-31' } });
  fireEvent.change(screen.getByLabelText('Card-number prefix'), { target: { value: 'PL' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create campaign' }));
};

describe('SP7 setup changes refresh /scratch/me', () => {
  it('a created campaign re-reads /me; a refused create does not', async () => {
    const refresh = vi.fn(async () => undefined);
    let created = false;
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns' && !i?.method ? ok([{ ...campaign, clubCount: 1, cardCount: 0 }]) : undefined));
    routes.push((u, i) => {
      if (u !== '/api/scratch/setup/campaigns' || i?.method !== 'POST') return undefined;
      if (!created) return { status: 422, body: { success: false, error: 'x', details: { problems: ['Problem A.'] } } };
      return ok({ ...campaign, id: 'c2', code: 'PL26' });
    });
    render(withMe(<CampaignsPage />, refresh));
    await screen.findByText(/Pladis 25/);
    fillCreate();
    expect(await screen.findByText('Problem A.')).toBeInTheDocument();
    expect(refresh).not.toHaveBeenCalled();
    created = true;
    fireEvent.click(screen.getByRole('button', { name: 'Create campaign' }));
    expect(await screen.findByText(/Campaign PL26 created/)).toBeInTheDocument();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('switch on (success) re-reads /me; a refused switch does not', async () => {
    const refresh = vi.fn(async () => undefined);
    let allow = false;
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    routes.push((u, i) => {
      if (u !== '/api/scratch/setup/campaigns/c1/switch' || i?.method !== 'POST') return undefined;
      return allow
        ? ok({ changed: true, warnings: [] })
        : { status: 422, body: { success: false, error: 'Campaign not switched on.', details: { problems: ['Reason one.'] } } };
    });
    render(withMe(<CampaignDetailPage />, refresh));
    fireEvent.click(await screen.findByRole('button', { name: 'Switch on' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, switch on' }));
    expect(await screen.findByText('Reason one.')).toBeInTheDocument();
    expect(refresh).not.toHaveBeenCalled();
    allow = true;
    fireEvent.click(screen.getByRole('button', { name: 'Switch on' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, switch on' }));
    expect(await screen.findByText(/Campaign switched ON/)).toBeInTheDocument();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('saving campaign details re-reads /me', async () => {
    const refresh = vi.fn(async () => undefined);
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail()) : undefined));
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && i?.method === 'PATCH' ? ok(campaign) : undefined));
    render(withMe(<CampaignDetailPage />, refresh));
    fireEvent.change(await screen.findByLabelText('Campaign name'), { target: { value: 'Pladis 25 renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save details' }));
    expect(await screen.findByText('Campaign saved.')).toBeInTheDocument();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });

  it('a saved club re-reads /me (club filters on the portal pages)', async () => {
    const refresh = vi.fn(async () => undefined);
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail({ clubs: [club()] })) : undefined));
    routes.push((u, i) => (u === '/api/scratch/setup/clubs/k1' && i?.method === 'PATCH' ? ok({ club: club(), warnings: [] }) : undefined));
    render(withMe(<ClubsPage />, refresh));
    const cap = await screen.findByLabelText('Cap per outlet (1–6)', { selector: '#c-k1' });
    fireEvent.change(cap, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save club' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  });
});

describe('SP8 live-state badge', () => {
  it('ENDED uses the same badge colour on the list and the detail page', async () => {
    const ended = { ...campaign, liveState: 'ENDED' };
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns' && !i?.method ? ok([{ ...ended, clubCount: 1, cardCount: 0 }]) : undefined));
    routes.push((u, i) => (u === '/api/scratch/setup/campaigns/c1' && !i?.method ? ok(detail({ campaign: ended })) : undefined));
    const list = render(<CampaignsPage />);
    const listBadge = await screen.findByText('Ended');
    const listClass = listBadge.className;
    list.unmount();
    render(<CampaignDetailPage />);
    const detailBadge = await screen.findByText('Ended');
    expect(detailBadge.className).toBe(listClass);
    expect(detailBadge.className).toMatch(/purple/); // `locked`, not the amber `warning`
  });
});
