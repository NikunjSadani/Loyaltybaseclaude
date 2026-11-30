/// <reference types="vitest/globals" />
/**
 * PGT — Owner Groups: per-parent GST Registration Type (Government Registration Document, owner decision 2026-11-28).
 *  PGT1: flag ON + owner → parent with a GSTIN and no type is highlighted + gets the Regular/Composition control;
 *        Save POSTs /api/kyc/parents/:id/gst-registration-type and the highlight clears.
 *  PGT2: the server's refusal is shown inline, verbatim.
 *  PGT3: flag OFF (Deoleo) → no control, no highlight, no row anchor (page unchanged).
 *  PGT4: a parent without a GSTIN gets no control.
 *  PGT5: a non-owner sees the highlight but no control.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const perms = { ok: true };
vi.mock('@/lib/admin-session', () => ({
  useAdminSession: () => ({ canManageSchemes: true }),
}));
vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({ has: () => perms.ok, loading: false, ready: true }),
}));

import AdminParentsPage from '../page';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const LOAD = { timeout: 15_000 };

const PARENTS = [
  {
    id: 'par-1', partnerCode: 'CPP-1', businessName: 'Group One', ownerName: 'A', phone: '9', gstNumber: '27ABCDE1234F1ZK',
    panNumber: 'ABCDE1234F', isActive: true, onboardedAt: '2026-01-01', childOutletCount: 2, pendingApproval: false,
    gstRegistrationType: null,
  },
  {
    id: 'par-2', partnerCode: 'CPP-2', businessName: 'Group Two', ownerName: 'B', phone: '8', gstNumber: null,
    isActive: true, onboardedAt: '2026-01-01', childOutletCount: 1, pendingApproval: false, gstRegistrationType: null,
  },
];

function stub(opts: { govReg: boolean; post?: { ok: boolean; body: unknown }; parents?: unknown[] }) {
  const calls: { url: string; method: string; body?: string }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body as string | undefined });
    if (url.startsWith('/api/admin/settings/features')) {
      return json({ success: true, data: { features: opts.govReg ? { kycGovRegistrationDoc: true } : {} } });
    }
    if (url.includes('/gst-registration-type')) {
      const r = opts.post ?? { ok: true, body: { success: true, data: { parentId: 'par-1', gstRegistrationType: 'REGULAR', previous: null } } };
      return json(r.body, r.ok ? 200 : 400);
    }
    if (url.startsWith('/api/admin/parents')) return json({ success: true, data: { parents: opts.parents ?? PARENTS } });
    return json({ success: true, data: {} });
  }));
  return calls;
}

beforeEach(() => { vi.unstubAllGlobals(); perms.ok = true; localStorage.clear(); });
afterEach(() => vi.unstubAllGlobals());

describe('PGT — parent GST Registration Type', { timeout: 30_000 }, () => {
  it('PGT1: flag ON → highlight + control; Save posts and clears the highlight', async () => {
    const calls = stub({ govReg: true });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    expect(within(row).getByTestId('parent-gst-type-missing')).toHaveTextContent("Type not set — children can't be invoiced with GST");
    expect(within(row).getByTestId('parent-gst-type-current')).toHaveTextContent('not set');
    expect(document.getElementById('parent-par-1')).not.toBeNull(); // #parent-<id> anchor target
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'REGULAR' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url === '/api/kyc/parents/par-1/gst-registration-type');
      expect(JSON.parse(post!.body!)).toEqual({ gstRegistrationType: 'REGULAR' });
    });
    await waitFor(() => expect(screen.queryByTestId('parent-gst-type-missing')).toBeNull(), LOAD);
    expect(within(screen.getByTestId('parent-gst-row-par-1')).getByTestId('parent-gst-type-current')).toHaveTextContent('Regular');
  });

  it('PGT2: the server refusal is shown inline, verbatim', async () => {
    stub({ govReg: true, post: { ok: false, body: { success: false, error: "The group's GST Registration Type is already Composition Scheme — the parent follows it." } } });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'REGULAR' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    expect(await within(row).findByTestId('parent-gst-type-error', undefined, LOAD)).toHaveTextContent(
      "The group's GST Registration Type is already Composition Scheme — the parent follows it.",
    );
    expect(within(row).getByTestId('parent-gst-type-missing')).toBeInTheDocument(); // still unset
  });

  it('PGT3: flag OFF → no control, no highlight, no anchor (unchanged page)', async () => {
    stub({ govReg: false });
    render(<AdminParentsPage />);
    await screen.findByText('Group One', undefined, LOAD);
    expect(screen.queryByTestId('parent-gst-row-par-1')).toBeNull();
    expect(screen.queryByTestId('parent-gst-type-missing')).toBeNull();
    expect(document.getElementById('parent-par-1')).toBeNull();
  });

  it('PGT4: a parent without a GSTIN gets no control', async () => {
    stub({ govReg: true });
    render(<AdminParentsPage />);
    await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    expect(screen.queryByTestId('parent-gst-row-par-2')).toBeNull();
  });

  it('PGT5: without kyc:gifsy_approve → highlight shown, no control', async () => {
    perms.ok = false;
    stub({ govReg: true });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    expect(within(row).getByTestId('parent-gst-type-missing')).toBeInTheDocument();
    expect(within(row).queryByTestId('parent-gst-type-select')).toBeNull();
  });
});

describe('PGT — group-level signals + un-assumed GIFSY', { timeout: 30_000 }, () => {
  const base = PARENTS[0];

  it('PGT6: group type set by a member → read-only "Group type: Regular (set by member outlet)", no badge, no control', async () => {
    stub({ govReg: true, parents: [{ ...base, gstRegistrationType: null, groupGstRegistrationType: 'REGULAR', groupTypeSource: 'MEMBER', parentTypeEditable: false }] });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    expect(within(row).getByTestId('parent-gst-type-member')).toHaveTextContent('Group type: Regular (set by member outlet)');
    expect(within(row).queryByTestId('parent-gst-type-missing')).toBeNull();
    expect(within(row).queryByTestId('parent-gst-type-select')).toBeNull();
  });

  it('PGT7: group signals present and the group type is null → badge + control (even if the parent row had a stale type)', async () => {
    stub({ govReg: true, parents: [{ ...base, gstRegistrationType: 'REGULAR', groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: true }] });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    expect(within(row).getByTestId('parent-gst-type-missing')).toBeInTheDocument();
    expect(within(row).getByTestId('parent-gst-type-current')).toHaveTextContent('not set');
  });

  it('PGT8: group type set by the PARENT → no badge, control shows the current value', async () => {
    stub({ govReg: true, parents: [{ ...base, gstRegistrationType: 'COMPOSITE', groupGstRegistrationType: 'COMPOSITE', groupTypeSource: 'PARENT', parentTypeEditable: true }] });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    expect(within(row).queryByTestId('parent-gst-type-missing')).toBeNull();
    expect(within(row).getByTestId('parent-gst-type-current')).toHaveTextContent('Composition Scheme');
  });

  it('PGT9: parentTypeEditable=false → no control', async () => {
    stub({ govReg: true, parents: [{ ...base, groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: false }] });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    expect(within(row).getByTestId('parent-gst-type-missing')).toBeInTheDocument();
    expect(within(row).queryByTestId('parent-gst-type-select')).toBeNull();
  });

  it('PGT10: un-assumed GIFSY with no groups → "Select a client to manage its groups" (not a silent empty state)', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'g1', role: 'GIFSY_ADMIN', name: 'Ops', phone: '1' }));
    stub({ govReg: false, parents: [] });
    render(<AdminParentsPage />);
    expect(await screen.findByTestId('parents-select-client', undefined, LOAD)).toHaveTextContent('Select a client to manage its groups');
    expect(screen.queryByText('No owner groups yet')).toBeNull();
  });

  it('PGT11: an assumed GIFSY (or tenant admin) with no groups keeps the normal empty state', async () => {
    localStorage.setItem('user', JSON.stringify({ id: 'g1', role: 'GIFSY_ADMIN', name: 'Ops', phone: '1' }));
    localStorage.setItem('assumedBrand', 'Bajaj');
    stub({ govReg: false, parents: [] });
    render(<AdminParentsPage />);
    expect(await screen.findByText('No owner groups yet', undefined, LOAD)).toBeInTheDocument();
    expect(screen.queryByTestId('parents-select-client')).toBeNull();
  });
});

describe('PGT — server confirmation + not-editable reason', { timeout: 30_000 }, () => {
  const base = PARENTS[0];

  it('PGT12: after Save the server message + appliesFrom are shown', async () => {
    stub({
      govReg: true,
      parents: [{ ...base, groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: true }],
      post: { ok: true, body: { success: true, data: {
        parentId: 'par-1', gstRegistrationType: 'COMPOSITE', previous: null,
        message: 'Group GST Registration Type set to Composition Scheme. (full text with lists)', headline: 'Group GST Registration Type set to Composition Scheme.', appliesFrom: '2026-12-01',
      } } },
    });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'COMPOSITE' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    const msg = await screen.findByTestId('parent-gst-type-saved-message', undefined, LOAD);
    expect(msg).toHaveTextContent('Group GST Registration Type set to Composition Scheme.');
    expect(msg).toHaveTextContent('Applies from 1 Dec 2026.');
    expect(screen.queryByTestId('parent-gst-type-missing')).toBeNull();
  });

  it('PGT13: appliesFrom absent → message only', async () => {
    stub({
      govReg: true,
      parents: [{ ...base, groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: true }],
      post: { ok: true, body: { success: true, data: { parentId: 'par-1', gstRegistrationType: 'REGULAR', previous: null, message: 'Saved.', headline: 'Saved.' } } },
    });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'REGULAR' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    const msg = await screen.findByTestId('parent-gst-type-saved-message', undefined, LOAD);
    expect(msg).toHaveTextContent('Saved.');
    expect(msg).not.toHaveTextContent('Applies from');
  });

  const kidRow = (id: string, over: Record<string, unknown> = {}) => ({
    partnerId: id, outletCode: `OUT-${id}`, outletName: `Store ${id}`, gstRegistrationType: 'COMPOSITE', previous: 'REGULAR',
    kycApproved: true, kycStatus: 'APPROVED', kycNote: null, ...over,
  });
  const saveWith = async (data: Record<string, unknown>, parentOver: Record<string, unknown> = {}) => {
    stub({
      govReg: true,
      parents: [{ ...base, gstRegistrationType: 'REGULAR', groupGstRegistrationType: 'REGULAR', groupTypeSource: 'PARENT', parentTypeEditable: true, ...parentOver }],
      post: { ok: true, body: { success: true, data: { parentId: 'par-1', gstRegistrationType: 'COMPOSITE', previous: 'REGULAR', ...data } } },
    });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'COMPOSITE' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    return row;
  };

  it('PGT19 (A10/A12): green line = headline only; changed children listed ONCE in the amber box with old → new + KYC note', async () => {
    await saveWith({
      message: 'Parent CPP-1 GST Registration Type set to Composition Scheme. 2 child outlet(s) … OUT-K1 (Store K1), OUT-K2 (KYC not approved yet).',
      headline: 'Parent CPP-1 GST Registration Type set to Composition Scheme. 2 child outlets updated — see below.',
      updatedChildren: [kidRow('K1'), kidRow('K2', { outletName: null, kycApproved: false, kycNote: 'KYC not approved yet' }), kidRow('K3', { kycNote: 'Suspended' })],
    });
    const msg = await screen.findByTestId('parent-gst-type-saved-message', undefined, LOAD);
    expect(msg).toHaveTextContent('Parent CPP-1 GST Registration Type set to Composition Scheme. 2 child outlets updated — see below.');
    expect(msg).not.toHaveTextContent('OUT-K1'); // A10: never the list in the green line
    const box = screen.getByTestId('parent-gst-type-children');
    const items = within(box).getAllByTestId('parent-gst-type-child');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent('OUT-K1 · Store K1: Regular → Composition Scheme');
    expect(items[1]).toHaveTextContent('OUT-K2: Regular → Composition Scheme');
    expect(items[1]).toHaveTextContent('(KYC not approved yet)');
    expect(items[2]).toHaveTextContent('(Suspended)'); // A12: the actual status, not "not approved yet"
    expect(items[2]).not.toHaveTextContent('not approved yet');
    expect(screen.getAllByText(/OUT-K1/)).toHaveLength(1); // shown exactly once on the page
  });

  it('PGT21 (A11): every NOT-changed group gets a heading with its count; only the one-line summary is role="status"; scroll-capped', async () => {
    await saveWith({
      headline: 'Saved.',
      updatedChildren: [kidRow('K1')],
      unregisteredChildren: [kidRow('U1', { gstRegistrationType: 'UNREGISTERED' }), kidRow('U2', { outletName: null, kycApproved: false, kycNote: 'KYC not approved yet' })],
      invalidGstinChildren: [kidRow('I1', { gstinMasked: '27…4F1Z' })],
      panMismatchChildren: [kidRow('P1')],
      noTypeChildren: [kidRow('N1', { gstRegistrationType: null })],
    });
    const box = await screen.findByTestId('parent-gst-type-children', undefined, LOAD);
    expect(box).not.toHaveAttribute('role'); // the list region is NOT a live region
    const summary = within(box).getByTestId('parent-gst-type-children-summary');
    expect(summary).toHaveAttribute('role', 'status');
    expect(summary).toHaveTextContent('1 child outlet updated · 5 child outlets need attention');
    expect(within(box).getByTestId('parent-gst-type-children-scroll').className).toMatch(/max-h-64/);
    expect(within(box).getByTestId('parent-gst-type-children-scroll').className).toMatch(/overflow-y-auto/);
    expect(within(box).getByTestId('parent-gst-group-changed')).toHaveTextContent('Changed to follow the parent (1)');
    expect(within(box).getByTestId('parent-gst-group-unregistered')).toHaveTextContent('Not changed, invoiced without GST (no GSTIN of their own, Unregistered) (2)');
    expect(within(box).getByTestId('parent-gst-group-invalidGstin')).toHaveTextContent('Not changed — GSTIN on file looks invalid (invoiced on its own GSTIN) (1)');
    expect(within(box).getByTestId('parent-gst-group-invalidGstin')).toHaveTextContent("OUT-I1 · Store I1 '27…4F1Z'");
    expect(within(box).getByTestId('parent-gst-group-panMismatch')).toHaveTextContent("Not changed — PAN differs from the group GSTIN's PAN (already flagged at invoicing) (1)");
    expect(within(box).getByTestId('parent-gst-group-noType')).toHaveTextContent('No GST type set — invoiced without GST until set (1)');
    const u = within(box).getAllByTestId('parent-gst-unregistered-child');
    expect(u[1]).toHaveTextContent('OUT-U2');
    expect(u[1]).toHaveTextContent('(KYC not approved yet)');
  });

  it('PGT22: only NOT-changed children → just those groups (no "Changed" section)', async () => {
    await saveWith({ headline: 'Saved.', updatedChildren: [], unregisteredChildren: [kidRow('U1', { gstRegistrationType: 'UNREGISTERED' })] });
    const box = await screen.findByTestId('parent-gst-type-children', undefined, LOAD);
    expect(within(box).queryByTestId('parent-gst-group-changed')).toBeNull();
    expect(within(box).getAllByTestId('parent-gst-unregistered-child')).toHaveLength(1);
  });

  it('PGT20: no children at all → no box', async () => {
    await saveWith({ headline: 'Saved.', updatedChildren: [], unregisteredChildren: [] });
    await screen.findByTestId('parent-gst-type-saved-message', undefined, LOAD);
    expect(screen.queryByTestId('parent-gst-type-children')).toBeNull();
  });

  it('PGT23 (A13): the list GET gstAttention → a collapsed "N outlets need attention" line (persists across reloads)', async () => {
    stub({ govReg: true, parents: [{
      ...base, groupGstRegistrationType: 'REGULAR', groupTypeSource: 'PARENT', parentTypeEditable: true,
      gstAttention: { count: 2, unregistered: [kidRow('U1', { gstRegistrationType: 'UNREGISTERED' })], noType: [kidRow('N1')], invalidGstin: [], panMismatch: [] },
    }] });
    render(<AdminParentsPage />);
    const att = await screen.findByTestId('parent-gst-attention', undefined, LOAD);
    expect(att.tagName).toBe('DETAILS');
    expect(att).not.toHaveAttribute('open'); // collapsed
    expect(att.querySelector('summary')).toHaveTextContent('2 outlets need attention');
    expect(within(att).getByTestId('parent-gst-group-unregistered')).toHaveTextContent('(1)');
    expect(within(att).getByTestId('parent-gst-group-noType')).toHaveTextContent('(1)');
  });

  it('PGT24 (A13): count 0 → no line; a viewer without the control still sees the line', async () => {
    perms.ok = false;
    stub({ govReg: true, parents: [
      {
        ...base, groupGstRegistrationType: 'REGULAR', groupTypeSource: 'PARENT', parentTypeEditable: true,
        gstAttention: { count: 1, unregistered: [kidRow('U1')], noType: [], invalidGstin: [], panMismatch: [] },
      },
      {
        ...base, id: 'par-3', partnerCode: 'CPP-3', businessName: 'Group Three', groupGstRegistrationType: 'REGULAR',
        groupTypeSource: 'PARENT', parentTypeEditable: true, gstAttention: { count: 0 },
      },
    ] });
    render(<AdminParentsPage />);
    await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    expect(screen.getAllByTestId('parent-gst-attention')).toHaveLength(1);
    expect(within(screen.getByTestId('parent-gst-row-par-1')).getByTestId('parent-gst-attention')).toBeInTheDocument();
  });

  it('PGT25 (A13): after a save the attention line is replaced by the save fresh lists', async () => {
    await saveWith(
      { headline: 'Saved.', updatedChildren: [], unregisteredChildren: [], noTypeChildren: [] },
      { gstAttention: { count: 1, unregistered: [kidRow('U1')], noType: [], invalidGstin: [], panMismatch: [] } },
    );
    await screen.findByTestId('parent-gst-type-saved-message', undefined, LOAD);
    await waitFor(() => expect(screen.queryByTestId('parent-gst-attention')).toBeNull(), LOAD);
  });

  it('PGT26: "Out of sync" group in the attention line + "Re-apply parent type" re-saves the CURRENT type; result in the amber box', async () => {
    const calls = stub({
      govReg: true,
      parents: [{
        ...base, gstRegistrationType: 'REGULAR', groupGstRegistrationType: 'REGULAR', groupTypeSource: 'PARENT', parentTypeEditable: true,
        gstAttention: { count: 1, outOfSync: [kidRow('K1', { gstRegistrationType: 'COMPOSITE' })], unregistered: [], noType: [], invalidGstin: [], panMismatch: [] },
      }],
      post: { ok: true, body: { success: true, data: {
        parentId: 'par-1', gstRegistrationType: 'REGULAR', previous: 'REGULAR',
        headline: 'Parent CPP-1 GST Registration Type is already Regular — nothing changed on the parent. 1 child outlet updated — see below.',
        updatedChildren: [kidRow('K1', { previous: 'COMPOSITE', gstRegistrationType: 'REGULAR' })],
        unregisteredChildren: [], invalidGstinChildren: [], panMismatchChildren: [], noTypeChildren: [],
      } } },
    });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    const att = within(row).getByTestId('parent-gst-attention');
    expect(within(att).getByTestId('parent-gst-group-outOfSync')).toHaveTextContent('Out of sync — still on the old type (1)');
    const btn = within(row).getByTestId('parent-gst-type-reapply');
    expect(btn).toHaveTextContent('Re-apply parent type');
    fireEvent.click(btn);
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url === '/api/kyc/parents/par-1/gst-registration-type');
      expect(JSON.parse(post!.body!)).toEqual({ gstRegistrationType: 'REGULAR' }); // the CURRENT type
    });
    const box = await screen.findByTestId('parent-gst-type-children', undefined, LOAD);
    expect(within(box).getAllByTestId('parent-gst-type-child')[0]).toHaveTextContent('OUT-K1 · Store K1: Composition Scheme → Regular');
    // The re-sync emptied "Out of sync" → the button and the attention line go away.
    await waitFor(() => expect(screen.queryByTestId('parent-gst-type-reapply')).toBeNull(), LOAD);
    expect(screen.queryByTestId('parent-gst-attention')).toBeNull();
  });

  it('PGT27: no out-of-sync children → no "Re-apply parent type" button', async () => {
    stub({ govReg: true, parents: [{
      ...base, gstRegistrationType: 'REGULAR', groupGstRegistrationType: 'REGULAR', groupTypeSource: 'PARENT', parentTypeEditable: true,
      gstAttention: { count: 1, outOfSync: [], unregistered: [kidRow('U1')], noType: [], invalidGstin: [], panMismatch: [] },
    }] });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    expect(within(row).getByTestId('parent-gst-attention')).toBeInTheDocument();
    expect(within(row).queryByTestId('parent-gst-type-reapply')).toBeNull();
  });

  it('PGT28 (CI flake root cause): a pick made BEFORE the control\'s mount effect runs is NOT reset to the current type', async () => {
    // Under load the test's change event can land between React's commit (the select is in the DOM) and the flush of
    // the control's passive mount effect. The old "sync value from `current`" effect then ran AFTER the pick and reset
    // it (COMPOSITE → REGULAR = current) → Save disabled → no POST (PGT25 / PGT2 failed this way in CI). This forces
    // that order deterministically: the pick fires from a MutationObserver the moment the select is inserted.
    const calls = stub({
      govReg: true,
      parents: [{ ...base, gstRegistrationType: 'REGULAR', groupGstRegistrationType: 'REGULAR', groupTypeSource: 'PARENT', parentTypeEditable: true }],
      post: { ok: true, body: { success: true, data: { parentId: 'par-1', gstRegistrationType: 'COMPOSITE', previous: 'REGULAR', headline: 'Saved.' } } },
    });
    let picked = false;
    const mo = new MutationObserver(() => {
      const sel = document.querySelector('[data-testid="parent-gst-type-select"]');
      if (sel && !picked) {
        picked = true;
        fireEvent.change(sel, { target: { value: 'COMPOSITE' } });
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
    try {
      render(<AdminParentsPage />);
      const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
      await waitFor(() => expect(picked).toBe(true), LOAD);
      // The pick survives the mount effect: the select keeps COMPOSITE and Save is enabled.
      await waitFor(() => expect((within(row).getByTestId('parent-gst-type-select') as HTMLSelectElement).value).toBe('COMPOSITE'), LOAD);
      expect(within(row).getByTestId('parent-gst-type-save')).not.toBeDisabled();
      fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
      await waitFor(() => {
        const post = calls.find((c) => c.method === 'POST' && c.url === '/api/kyc/parents/par-1/gst-registration-type');
        expect(JSON.parse(post!.body!)).toEqual({ gstRegistrationType: 'COMPOSITE' });
      }, LOAD);
    } finally {
      mo.disconnect();
    }
  });

  it('PGT29: when the current type really changes (a save / refresh), the select follows it', async () => {
    await saveWith({ headline: 'Saved.', updatedChildren: [] });
    await screen.findByTestId('parent-gst-type-saved-message', undefined, LOAD);
    const row = screen.getByTestId('parent-gst-row-par-1');
    await waitFor(() => expect(within(row).getByTestId('parent-gst-type-current')).toHaveTextContent('Composition Scheme'), LOAD);
    expect((within(row).getByTestId('parent-gst-type-select') as HTMLSelectElement).value).toBe('COMPOSITE');
    expect(within(row).getByTestId('parent-gst-type-save')).toBeDisabled(); // value === current again
  });

  it('PGT14: control hidden → parentTypeNotEditableReason shown', async () => {
    stub({ govReg: true, parents: [{
      ...base, groupGstRegistrationType: 'REGULAR', groupTypeSource: 'MEMBER', parentTypeEditable: false,
      parentTypeNotEditableReason: 'The group type follows outlet OUT-7 (first approved with the group GSTIN).',
    }] });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    expect(within(row).getByTestId('parent-gst-type-not-editable')).toHaveTextContent(
      'The group type follows outlet OUT-7 (first approved with the group GSTIN).',
    );
    expect(within(row).queryByTestId('parent-gst-type-select')).toBeNull();
  });
});

describe('PGT — valid GSTIN + non-setter wording', { timeout: 30_000 }, () => {
  const base = PARENTS[0];

  it('PGT15: an INVALID GSTIN never shows "Type not set" or the control', async () => {
    stub({ govReg: true, parents: [{ ...base, gstNumber: '27ABCDE1234', groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: true }] });
    render(<AdminParentsPage />);
    await screen.findByText('Group One', undefined, LOAD);
    expect(screen.queryByTestId('parent-gst-row-par-1')).toBeNull();
    expect(screen.queryByTestId('parent-gst-type-missing')).toBeNull();
  });

  it('PGT16: a lower-case / padded valid GSTIN is accepted (API normalises it)', async () => {
    stub({ govReg: true, parents: [{ ...base, gstNumber: ' 27abcde1234f1zk ', groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: true }] });
    render(<AdminParentsPage />);
    expect(await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD)).toBeInTheDocument();
  });

  it('PGT17: a viewer who cannot set the type sees "— a Gifsy admin must set it"', async () => {
    perms.ok = false;
    stub({ govReg: true, parents: [{ ...base, groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: true }] });
    render(<AdminParentsPage />);
    expect(await screen.findByTestId('parent-gst-type-missing', undefined, LOAD)).toHaveTextContent(
      "Type not set — children can't be invoiced with GST — a Gifsy admin must set it",
    );
  });

  it('PGT18: an owner who can set it does NOT see the "a Gifsy admin must set it" suffix', async () => {
    stub({ govReg: true, parents: [{ ...base, groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: true }] });
    render(<AdminParentsPage />);
    expect(await screen.findByTestId('parent-gst-type-missing', undefined, LOAD)).not.toHaveTextContent('a Gifsy admin must set it');
  });
});
