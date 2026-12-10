/// <reference types="vitest/globals" />
/**
 * /scratch/unclaimed (1b B4): list with per-channel delivery incl. a channel with no message ("Never sent"); filters
 * reach the API; "Send a new link" asks first and says the old link stops; the real per-channel outcome is shown; MIS has
 * no resend (server row flag) and is told it is view only; Excel only when /me allows it, and a refused download is
 * shown loudly (never a silent empty file).
 * Run: npx vitest run src/app/scratch/unclaimed/__tests__/unclaimed-page.test.tsx
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const downloads: { blob: Blob; name: string }[] = [];
vi.mock('@/lib/download', () => ({ downloadBlob: (blob: Blob, name: string) => downloads.push({ blob, name }) }));

import Page from '../page';
import { ScratchMeContext, type ScratchMe } from '@/lib/scratch/me';
import type { ScratchUnclaimedRow } from '@/lib/scratch/history';

const campaign = { id: 'camp1', name: 'Diwali', code: 'DIW', startsAt: '', endsAt: '', liveState: 'LIVE' as const, live: true, closedReason: null, clubs: [{ id: 'club1', name: 'Gold', sortOrder: 1 }] };
const meOf = (over: Partial<ScratchMe>): ScratchMe => ({
  role: 'SALES_SO', kind: 'SALES', readOnly: false, seesAmounts: false, canExport: false, sales: null, campaigns: [campaign],
  nav: { dashboard: true, allocate: true, redeem: true, transactions: true, setup: false, unclaimed: true, reports: false, approvals: false, cardHistory: true },
  ...over,
});
const row = (over: Partial<ScratchUnclaimedRow> = {}): ScratchUnclaimedRow => ({
  id: 'r1', ref: 'SC-DIW-000001', createdAt: '2026-12-01T05:00:00.000Z', outletCode: '123456', outletName: 'Sharma Stores', inList: false,
  outletMobile: '9876543210', club: { id: 'club1', name: 'Gold' }, cardCount: 2, casesBefore: '0', casesAfter: '12.5', outletProgress: 'OPENED',
  firstOpenedAt: '2026-12-01T06:00:00.000Z', upiCaptured: false, scratchCompletedAt: null, linkIssuedAt: '2026-11-29T05:00:00.000Z', linkSendCount: 1,
  zoneKey: 'su-z', zoneLabel: 'Zed · E-Z', redeemedBy: { id: 'su1', name: 'Asha', employeeCode: 'E1', levelCode: 'XSR', removed: false },
  cards: [], totalAmountPaise: null, revealedAmountPaise: '0',
  delivery: [{ channel: 'WHATSAPP', status: 'NEVER_SENT', error: 'Never sent (the send step did not finish). Use Resend to send a new link.', at: '2026-11-29T05:00:00.000Z', neverSent: true, problem: true }],
  deliveryProblem: true, canResend: true, resendBlockedReason: null, canRotateLink: false, flags: null,
  managers: 'SO: Sam (E-S) › ASM: Ann (E-A)', daysWaiting: 3,
  ...over,
});

const json = (data: unknown, ok = true, status = 200) => ({ ok, status, headers: new Headers({ 'content-type': 'application/json' }), json: async () => (ok ? { success: true, data } : { success: false, error: data }) });
let fetchMock: ReturnType<typeof vi.fn>;
let items: ScratchUnclaimedRow[];
let readOnly = false;
const page = (me: ScratchMe) => (
  <ScratchMeContext.Provider value={{ status: 'ready', me, retry: () => {} }}>
    <Page />
  </ScratchMeContext.Provider>
);

beforeEach(() => {
  downloads.length = 0;
  items = [row()];
  readOnly = false;
  try { localStorage.clear(); } catch { /* ignore */ }
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/unclaimed.xlsx')) {
      return { ok: false, status: 403, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ success: false, error: 'Excel downloads are for Zonal (ZNM) and National (NSM) heads.' }) };
    }
    if (url.includes('/unclaimed')) return json({ campaign, scope: 'team', seesAmounts: false, canExport: false, readOnly, total: items.length, items, nextCursor: null });
    if (url.includes('/resend') && init?.method === 'POST') {
      return json({ allSent: false, anySent: true, failures: [{ channel: 'SMS', status: 'FAILED', error: 'DLT refused' }], messages: [{ channel: 'WHATSAPP', status: 'SENT', error: null }, { channel: 'SMS', status: 'FAILED', error: 'DLT refused' }] });
    }
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('/scratch/unclaimed', () => {
  it('shows each channel incl. "never sent" and a channel with no message at all; managers + waiting days', async () => {
    render(page(meOf({})));
    const item = await screen.findByTestId('unclaimed-SC-DIW-000001');
    expect(item).toHaveTextContent('WhatsApp: Never sent');
    expect(item).toHaveTextContent('SMS: No message with the current link');
    expect(item).toHaveTextContent('Opened');
    expect(item).toHaveTextContent('Waiting 3 days since redeemed');
    expect(item).toHaveTextContent('Managers above: SO: Sam (E-S) › ASM: Ann (E-A)');
    expect(item).toHaveTextContent('Not in list');
    expect(screen.getByRole('status')).toHaveTextContent('some links did not reach the outlet');
    expect(screen.queryByRole('button', { name: /Download Excel/ })).not.toBeInTheDocument();
  });

  it('filters reach the API (progress limited to the unclaimed stages, delivery problem — HO only)', async () => {
    render(page(meOf({ role: 'CLIENT_ADMIN', kind: 'HO', seesAmounts: true })));
    await screen.findByTestId('unclaimed-SC-DIW-000001');
    const options = within(screen.getByLabelText('Where the outlet stopped')).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['Any (not scratched yet)', 'Link sent', 'Opened', 'UPI given']);
    fireEvent.change(screen.getByLabelText('Where the outlet stopped'), { target: { value: 'UPI_CAPTURED' } });
    fireEvent.click(screen.getByLabelText('Link not delivered only'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => expect(fetchMock.mock.calls.map((c) => c[0]).some((u: string) => u.includes('progress=UPI_CAPTURED') && u.includes('delivery=problem') && u.includes('scope=all'))).toBe(true));
  });

  it('Resend asks first (channel, mobile, old link stops), then shows the per-channel outcome', async () => {
    render(page(meOf({})));
    const item = await screen.findByTestId('unclaimed-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { name: 'Resend on both' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Send a new link on WhatsApp and SMS?');
    expect(dialog).toHaveTextContent('A new link goes on WhatsApp and SMS.');
    expect(dialog).toHaveTextContent("The outlet's current link stops working");
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send new link' }));
    await waitFor(() => expect(item).toHaveTextContent('The new link went out on some channels only. The old link no longer works.'));
    expect(item).toHaveTextContent('SMS: Failed — DLT refused');
    expect(fetchMock).toHaveBeenCalledWith('/api/scratch/redemptions/r1/resend', expect.objectContaining({ method: 'POST', body: JSON.stringify({ channels: ['WHATSAPP', 'SMS'] }) }));
  });

  it('MIS: view only — no Send-a-new-link button, the server reason is shown', async () => {
    readOnly = true;
    items = [row({ canResend: false, resendBlockedReason: 'View only — MIS users cannot send links.' })];
    render(page(meOf({ role: 'MIS_USER', kind: 'MIS', readOnly: true, seesAmounts: true, canExport: true })));
    const item = await screen.findByTestId('unclaimed-SC-DIW-000001');
    expect(within(item).queryByRole('button', { name: /Send a new link|Resend/ })).not.toBeInTheDocument();
    expect(item).toHaveTextContent('View only — MIS users cannot send links.');
    expect(screen.getByText(/View only — you cannot send links\./)).toBeInTheDocument();
  });

  it('Excel: a refused download is shown loudly, nothing is saved', async () => {
    render(page(meOf({ role: 'CLIENT_ADMIN', kind: 'HO', seesAmounts: true, canExport: true })));
    await screen.findByTestId('unclaimed-SC-DIW-000001');
    fireEvent.click(screen.getByRole('button', { name: /Download Excel/ }));
    expect(await screen.findByText(/Excel download failed: Excel downloads are for Zonal/)).toBeInTheDocument();
    expect(downloads).toHaveLength(0);
  });

  it('a slow, older reply never overwrites the newer list; "Load more" never shows a row twice', async () => {
    let resolveOld!: (v: unknown) => void;
    const calls: string[] = [];
    fetchMock.mockImplementation(async (url: string) => {
      calls.push(url);
      if (calls.length === 1) return new Promise((r) => (resolveOld = r));
      if (url.includes('cursor=')) {
        return json({ campaign, scope: 'team', seesAmounts: false, canExport: false, readOnly: false, total: 2, items: [row({ id: 'new', ref: 'SC-NEW' }), row({ id: 'r2', ref: 'SC-DIW-000002' })], nextCursor: null });
      }
      return json({ campaign, scope: 'team', seesAmounts: false, canExport: false, readOnly: false, total: 2, items: [row({ id: 'new', ref: 'SC-NEW' })], nextCursor: 'new' });
    });
    render(page(meOf({ role: 'CLIENT_ADMIN', kind: 'HO', seesAmounts: true })));
    fireEvent.click(screen.getByLabelText('Link not delivered only'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(await screen.findByTestId('unclaimed-SC-NEW')).toBeInTheDocument();
    resolveOld(json({ campaign, scope: 'team', seesAmounts: false, canExport: false, readOnly: false, total: 1, items: [row({ id: 'old', ref: 'SC-OLD' })], nextCursor: null }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('unclaimed-SC-OLD')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByTestId('unclaimed-SC-DIW-000002')).toBeInTheDocument();
    expect(screen.getAllByTestId('unclaimed-SC-NEW')).toHaveLength(1);
  });

  it('a resend does not reset "waiting" days (counted from the redemption)', async () => {
    render(page(meOf({})));
    const item = await screen.findByTestId('unclaimed-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { name: 'Resend on both' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send new link' }));
    await waitFor(() => expect(item).toHaveTextContent('link sent 2 times'));
    expect(item).toHaveTextContent('Waiting 3 days since redeemed');
  });
});
describe('/scratch/unclaimed — UI defect fixes', () => {
  it('the row action is the "Send a new link" group with a channel choice (same as Redeem / Transactions)', async () => {
    render(page(meOf({})));
    const item = await screen.findByTestId('unclaimed-SC-DIW-000001');
    const group = within(item).getByRole('group', { name: 'Send a new link' });
    expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual(['Resend on WhatsApp', 'Resend by SMS', 'Resend on both']);
    expect(within(item).queryByRole('button', { name: /Resend link/ })).not.toBeInTheDocument();
  });

  it('"Resend by SMS": the confirm says the WhatsApp link stops too; channels=[SMS] is sent; WhatsApp then shows no current message', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url.includes('/resend') && init?.method === 'POST'
        ? json({ allSent: true, anySent: true, failures: [], messages: [{ channel: 'SMS', status: 'SENT', error: null }] })
        : base(url, init),
    );
    render(page(meOf({})));
    const item = await screen.findByTestId('unclaimed-SC-DIW-000001');
    fireEvent.click(within(item).getByRole('button', { name: 'Resend by SMS' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Send a new link by SMS?');
    expect(dialog).toHaveTextContent('on 9876543210. A new link goes by SMS.');
    expect(dialog).toHaveTextContent('including the one they got by WhatsApp; no new WhatsApp message is sent.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send new link' }));
    await waitFor(() => expect(item).toHaveTextContent('A new link was sent by SMS'));
    const call = fetchMock.mock.calls.find((c) => c[0] === '/api/scratch/redemptions/r1/resend')!;
    expect(JSON.parse(call[1].body)).toEqual({ channels: ['SMS'] });
    expect(item).toHaveTextContent('WhatsApp: No message with the current link');
  });

  it('a row the server marks not resendable (scratched / campaign closed) has no resend choice — the reason instead', async () => {
    items = [row({ canResend: false, resendBlockedReason: 'The campaign has ended. Links can no longer be sent.' })];
    render(page(meOf({})));
    const item = await screen.findByTestId('unclaimed-SC-DIW-000001');
    expect(within(item).queryByRole('group', { name: 'Send a new link' })).not.toBeInTheDocument();
    expect(item).toHaveTextContent('The campaign has ended. Links can no longer be sent.');
  });

  it('Redeemed from after Redeemed to: inline error, filters are not applied (no request)', async () => {
    render(page(meOf({})));
    await screen.findByTestId('unclaimed-SC-DIW-000001');
    const calls = fetchMock.mock.calls.length;
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-05' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-12-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('is after “Redeemed to”');
    expect(screen.getByLabelText('To')).toHaveAttribute('aria-invalid', 'true');
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock.mock.calls.length).toBe(calls);
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('from=2026-12-01') && String(c[0]).includes('to=2026-12-01'))).toBe(true));
  });
});

// ── Owner 2026-12-07: "we dont need to show whatsapp and sms delivery status to the sales team" ──
describe('/scratch/unclaimed — no delivery status for SALES; HO "not delivered" = reached on NO channel', () => {
  it('SALES: no per-channel badges, no delivery notes, no "Link not delivered only" filter; resend says only the channel', async () => {
    items = [row({ delivery: null, deliveryProblem: null })];
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url.includes('/resend') && init?.method === 'POST' ? json({ redemption: {}, channels: ['SMS'], deliveryHidden: true }) : base(url, init),
    );
    render(page(meOf({})));
    const item = await screen.findByTestId('unclaimed-SC-DIW-000001');
    expect(within(item).queryByTestId('unclaimed-delivery-SC-DIW-000001')).not.toBeInTheDocument();
    expect(item).not.toHaveTextContent(/WhatsApp:|SMS:|Never sent|delivered|Failed/);
    expect(screen.queryByLabelText('Link not delivered only')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls[0][0]).not.toContain('delivery=');
    fireEvent.click(within(item).getByRole('button', { name: 'Resend by SMS' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send new link' }));
    await waitFor(() => expect(item).toHaveTextContent('New link sent by SMS. The old link no longer works.'));
    expect(item).not.toHaveTextContent(/WhatsApp:|SMS:|waiting for delivery|delivered/i);
    expect(item).toHaveTextContent('link sent 2 times');
  });

  it('HO: a channel with no current-link message is neutral when the other channel reached the outlet; red only when none did', async () => {
    items = [
      row({ id: 'a', ref: 'SC-A', delivery: [{ channel: 'SMS', status: 'DELIVERED', error: null, at: '2026-12-01T05:00:00.000Z', neverSent: false, problem: false }], deliveryProblem: false }),
      row({ id: 'b', ref: 'SC-B', delivery: [{ channel: 'SMS', status: 'FAILED', error: 'x', at: '2026-12-01T05:00:00.000Z', neverSent: false, problem: true }], deliveryProblem: true }),
    ];
    render(page(meOf({ role: 'CLIENT_ADMIN', kind: 'HO', seesAmounts: true })));
    const a = await screen.findByTestId('unclaimed-delivery-SC-A');
    expect(within(a).getByText('WhatsApp: No message with the current link').className).not.toMatch(/red|danger/);
    const b = screen.getByTestId('unclaimed-delivery-SC-B');
    expect(within(b).getByText('WhatsApp: No message with the current link').className).toMatch(/red|danger/);
    expect(screen.getByLabelText('Link not delivered only')).toBeInTheDocument();
  });
});

describe('/scratch/unclaimed — tier hidden (SALES_ISR + switch ON, owner 2026-12-07)', () => {
  it('no Club filter and no club on the row', async () => {
    items = [row({ club: null, delivery: null, deliveryProblem: null })];
    render(page(meOf({ role: 'SALES_ISR', tierHidden: true, campaigns: [{ ...campaign, clubs: [] }] })));
    const item = await screen.findByTestId('unclaimed-SC-DIW-000001');
    expect(screen.queryByLabelText('Club')).toBeNull();
    expect(item).not.toHaveTextContent('Gold');
    expect(item).toHaveTextContent('2 cards · outlet mobile 9876543210');
  });
});

describe('/scratch/unclaimed — link handed over by Gifsy (audit 2026-12-08)', () => {
  it('HO: says "Link handed over by Gifsy", no red per-channel badges', async () => {
    items = [row({ delivery: [], deliveryProblem: false, linkHandedOver: true })];
    render(page(meOf({ role: 'CLIENT_ADMIN', kind: 'HO', seesAmounts: true })));
    const item = await screen.findByTestId('unclaimed-SC-DIW-000001');
    expect(within(item).getByTestId('unclaimed-handed-over-SC-DIW-000001')).toHaveTextContent('Link handed over by Gifsy (no message with the current link)');
    expect(within(item).queryByTestId('unclaimed-delivery-SC-DIW-000001')).not.toBeInTheDocument();
  });
});
