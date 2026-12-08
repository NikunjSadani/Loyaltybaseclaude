/// <reference types="vitest/globals" />
/**
 * ONE campaign choice for the whole scratch portal (owner item 4, SCRATCH-OLD-VS-NEW-UI §1): the header switch
 * (ScratchCampaignSwitch, like the old app's CampaignToggle) drives every page under WithScratchCampaign through the
 * portal store in lib/scratch/me (`?c=` + `scratch.portal.campaign` + change event).
 *   - 0 campaigns → nothing; 1 → the name as plain text; 2–4 → buttons (sm+) + compact select (phones); 5+ → select;
 *   - switching updates `?c=`, storage AND the page; a page under the header shows no picker of its own;
 *   - `?c=` on arrival wins over the remembered one (and is remembered); an unknown id falls back to the first live;
 *   - closed campaigns stay selectable, labelled with their state.
 * Run: npx vitest run src/app/scratch/__tests__/scratch-campaign-switch.test.tsx
 */
import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import { ScratchMeContext, recallCampaign, type ScratchMe, type ScratchMeCampaign, type ScratchMeHandle } from '@/lib/scratch/me';
import { ScratchCampaignSwitch, ScratchHeaderCampaignContext } from '../_components/scratch-campaign-switch';
import { WithScratchCampaign } from '../_components/scratch-shared';

const camp = (id: string, name: string, over: Partial<ScratchMeCampaign> = {}): ScratchMeCampaign => ({
  id, name, code: id.toUpperCase(), startsAt: '', endsAt: '', liveState: 'LIVE', live: true, closedReason: null, clubs: [], ...over,
});
const meWith = (campaigns: ScratchMeCampaign[]): ScratchMe => ({
  role: 'CLIENT_ADMIN', kind: 'HO', readOnly: false, seesAmounts: true, canExport: true, sales: null,
  nav: { dashboard: true, allocate: true, redeem: false, transactions: true, unclaimed: true, reports: true, setup: false, approvals: true, cardHistory: true },
  campaigns,
});
const handle = (campaigns: ScratchMeCampaign[]): ScratchMeHandle => ({ status: 'ready', me: meWith(campaigns), retry: () => {} });

/** The shell's header + one page, as layout.tsx wires them. */
function Portal({ campaigns, header = true }: { campaigns: ScratchMeCampaign[]; header?: boolean }) {
  return (
    <ScratchMeContext.Provider value={handle(campaigns)}>
      {header && (
        <header data-testid="header">
          <ScratchCampaignSwitch campaigns={campaigns} />
        </header>
      )}
      <ScratchHeaderCampaignContext.Provider value={header}>
        <WithScratchCampaign>
          {(_me, campaign, picker) => (
            <main>
              <div data-testid="page-picker">{picker}</div>
              <p data-testid="page-campaign">{campaign.name}</p>
            </main>
          )}
        </WithScratchCampaign>
      </ScratchHeaderCampaignContext.Provider>
    </ScratchMeContext.Provider>
  );
}

const A = camp('a', 'Diwali');
const B = camp('b', 'Holi');
const C = camp('c', 'Summer', { live: false, liveState: 'ENDED', closedReason: 'Ended' });

const search = () => new URLSearchParams(window.location.search);

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/scratch/transactions?status=PENDING');
});

describe('header campaign switch', () => {
  it('no campaigns → no switch at all', () => {
    const { container } = render(<ScratchCampaignSwitch campaigns={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('one campaign → its name as plain text, no buttons / select, and the page shows no picker either', async () => {
    render(<Portal campaigns={[A]} />);
    await act(async () => {});
    expect(within(screen.getByTestId('header')).getByTestId('scratch-campaign-single').textContent).toBe('Campaign: Diwali');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Campaign' })).toBeNull();
    expect(screen.getByTestId('page-campaign').textContent).toBe('Diwali');
  });

  it('2–4 campaigns → buttons (sm+) and a phone select; the page under the header has NO own picker', async () => {
    render(<Portal campaigns={[A, B, C]} />);
    await act(async () => {});
    const group = screen.getByRole('group', { name: 'Campaign' });
    expect(group.className.split(/\s+/)).toEqual(expect.arrayContaining(['hidden', 'sm:inline-flex']));
    const buttons = within(group).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Diwali', 'Holi', 'Summer (Ended)']); // closed stays selectable
    expect(buttons[0]).toHaveAttribute('aria-pressed', 'true'); // first live by default
    const phone = screen.getByRole('combobox', { name: 'Campaign' });
    expect(phone.closest('label')!.className.split(/\s+/)).toContain('sm:hidden');
    expect(phone.className.split(/\s+/)).toContain('min-h-11'); // 44 px touch target on phones
    expect(screen.getAllByRole('combobox')).toHaveLength(1); // only the header's — no per-page picker
    expect(screen.getByTestId('page-picker')).toBeEmptyDOMElement();
  });

  it('switching with the buttons updates ?c= (other params kept), storage AND the page', async () => {
    render(<Portal campaigns={[A, B, C]} />);
    await act(async () => {});
    expect(screen.getByTestId('page-campaign').textContent).toBe('Diwali');
    fireEvent.click(screen.getByRole('button', { name: 'Summer (Ended)' }));
    expect(screen.getByTestId('page-campaign').textContent).toBe('Summer');
    expect(search().get('c')).toBe('c');
    expect(search().get('status')).toBe('PENDING');
    expect(window.location.pathname).toBe('/scratch/transactions');
    expect(localStorage.getItem('scratch.portal.campaign')).toBe('c');
    expect(screen.getByRole('button', { name: 'Summer (Ended)' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('combobox', { name: 'Campaign' })).toHaveValue('c'); // phone select agrees
  });

  it('phone fallback: the select switches the header, the URL, storage and the page the same way', async () => {
    render(<Portal campaigns={[A, B]} />);
    await act(async () => {});
    fireEvent.change(screen.getByRole('combobox', { name: 'Campaign' }), { target: { value: 'b' } });
    expect(screen.getByTestId('page-campaign').textContent).toBe('Holi');
    expect(search().get('c')).toBe('b');
    expect(localStorage.getItem('scratch.portal.campaign')).toBe('b');
    expect(screen.getByRole('button', { name: 'Holi' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('5+ campaigns → the select at every width (no buttons)', async () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((id) => camp(id, `Camp ${id}`));
    render(<Portal campaigns={many} />);
    await act(async () => {});
    expect(screen.queryByRole('group', { name: 'Campaign' })).toBeNull();
    const select = screen.getByRole('combobox', { name: 'Campaign' });
    expect(select.closest('label')!.className.split(/\s+/)).not.toContain('sm:hidden');
    expect(within(select).getAllByRole('option')).toHaveLength(5);
  });

  it('?c= on arrival wins over the remembered campaign, and is remembered for the next page', async () => {
    localStorage.setItem('scratch.portal.campaign', 'a');
    window.history.replaceState(null, '', '/scratch/approvals?c=b');
    render(<Portal campaigns={[A, B]} />);
    await act(async () => {});
    expect(screen.getByTestId('page-campaign').textContent).toBe('Holi');
    expect(localStorage.getItem('scratch.portal.campaign')).toBe('b');
    // next page (nav links carry no ?c=) → the remembered choice
    window.history.replaceState(null, '', '/scratch/payments');
    expect(recallCampaign()).toBe('b');
  });

  it('remembered campaign is used on a page without ?c=; an unknown id falls back to the first live one', async () => {
    localStorage.setItem('scratch.portal.campaign', 'b');
    const { unmount } = render(<Portal campaigns={[A, B]} />);
    await act(async () => {});
    expect(screen.getByTestId('page-campaign').textContent).toBe('Holi');
    unmount();
    localStorage.setItem('scratch.portal.campaign', 'gone');
    render(<Portal campaigns={[C, B]} />);
    await act(async () => {});
    expect(screen.getByTestId('page-campaign').textContent).toBe('Holi');
  });

  it('another tab switching the campaign (storage event) moves this tab too', async () => {
    render(<Portal campaigns={[A, B]} />);
    await act(async () => {});
    act(() => {
      localStorage.setItem('scratch.portal.campaign', 'b');
      window.dispatchEvent(new StorageEvent('storage', { key: 'scratch.portal.campaign', newValue: 'b' }));
    });
    expect(screen.getByTestId('page-campaign').textContent).toBe('Holi');
  });

  it('a page rendered outside the shell (no header) still offers the same choice as its own select — 2+ campaigns only', async () => {
    const { unmount } = render(<Portal campaigns={[A, B]} header={false} />);
    await act(async () => {});
    const own = within(screen.getByTestId('page-picker')).getByRole('combobox', { name: 'Campaign' });
    fireEvent.change(own, { target: { value: 'b' } });
    expect(screen.getByTestId('page-campaign').textContent).toBe('Holi');
    expect(search().get('c')).toBe('b');
    unmount();
    render(<Portal campaigns={[A]} header={false} />);
    await act(async () => {});
    expect(screen.getByTestId('page-picker')).toBeEmptyDOMElement();
  });
});
