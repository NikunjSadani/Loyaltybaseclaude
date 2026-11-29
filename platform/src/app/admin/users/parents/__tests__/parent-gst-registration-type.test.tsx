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
    await waitFor(() => expect(screen.queryByTestId('parent-gst-type-missing')).toBeNull());
    expect(within(screen.getByTestId('parent-gst-row-par-1')).getByTestId('parent-gst-type-current')).toHaveTextContent('Regular');
  });

  it('PGT2: the server refusal is shown inline, verbatim', async () => {
    stub({ govReg: true, post: { ok: false, body: { success: false, error: "The group's GST Registration Type is already Composition Scheme — the parent follows it." } } });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'REGULAR' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    expect(await within(row).findByTestId('parent-gst-type-error')).toHaveTextContent(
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
        message: 'Group GST Registration Type set to Composition Scheme.', appliesFrom: '2026-12-01',
      } } },
    });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'COMPOSITE' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    const msg = await screen.findByTestId('parent-gst-type-saved-message');
    expect(msg).toHaveTextContent('Group GST Registration Type set to Composition Scheme.');
    expect(msg).toHaveTextContent('Applies from 1 Dec 2026.');
    expect(screen.queryByTestId('parent-gst-type-missing')).toBeNull();
  });

  it('PGT13: appliesFrom absent → message only', async () => {
    stub({
      govReg: true,
      parents: [{ ...base, groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: true }],
      post: { ok: true, body: { success: true, data: { parentId: 'par-1', gstRegistrationType: 'REGULAR', previous: null, message: 'Saved.' } } },
    });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'REGULAR' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    const msg = await screen.findByTestId('parent-gst-type-saved-message');
    expect(msg).toHaveTextContent('Saved.');
    expect(msg).not.toHaveTextContent('Applies from');
  });

  it('PGT19: children that followed the parent are LISTED after Save (code + name + old → new; KYC-pending flagged)', async () => {
    stub({
      govReg: true,
      parents: [{ ...base, gstRegistrationType: 'REGULAR', groupGstRegistrationType: 'REGULAR', groupTypeSource: 'PARENT', parentTypeEditable: true }],
      post: { ok: true, body: { success: true, data: {
        parentId: 'par-1', gstRegistrationType: 'COMPOSITE', previous: 'REGULAR', message: 'Parent CPP-1 GST Registration Type set to Composition.',
        updatedChildren: [
          { partnerId: 'k1', outletCode: 'OUT-K1', outletName: 'Store K1', previous: 'REGULAR', gstRegistrationType: 'COMPOSITE', kycApproved: true, kycStatus: 'APPROVED' },
          { partnerId: 'k2', outletCode: 'OUT-K2', outletName: null, previous: 'REGULAR', gstRegistrationType: 'COMPOSITE', kycApproved: false, kycStatus: 'PENDING_GIFSY' },
        ],
      } } },
    });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'COMPOSITE' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    const box = await screen.findByTestId('parent-gst-type-children');
    expect(box).toHaveAttribute('role', 'alert');
    expect(box).toHaveTextContent('2 child outlets without their own GSTIN were changed to follow the parent');
    const items = within(box).getAllByTestId('parent-gst-type-child');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('OUT-K1 · Store K1: Regular → Composition Scheme');
    expect(items[1]).toHaveTextContent('OUT-K2: Regular → Composition Scheme');
    expect(items[1]).toHaveTextContent('KYC not approved yet');
    expect(items[0]).not.toHaveTextContent('KYC not approved yet');
  });

  it('PGT21: Unregistered no-GSTIN children are listed as a SEPARATE "Not changed" group', async () => {
    stub({
      govReg: true,
      parents: [{ ...base, gstRegistrationType: 'REGULAR', groupGstRegistrationType: 'REGULAR', groupTypeSource: 'PARENT', parentTypeEditable: true }],
      post: { ok: true, body: { success: true, data: {
        parentId: 'par-1', gstRegistrationType: 'COMPOSITE', previous: 'REGULAR', message: 'Saved.',
        updatedChildren: [
          { partnerId: 'k1', outletCode: 'OUT-K1', outletName: 'Store K1', previous: 'REGULAR', gstRegistrationType: 'COMPOSITE', kycApproved: true, kycStatus: 'APPROVED' },
        ],
        unregisteredChildren: [
          { partnerId: 'u1', outletCode: 'OUT-U1', outletName: 'Store U1', gstRegistrationType: 'UNREGISTERED', kycApproved: true, kycStatus: 'APPROVED' },
          { partnerId: 'u2', outletCode: 'OUT-U2', outletName: null, gstRegistrationType: 'UNREGISTERED', kycApproved: false, kycStatus: 'PENDING_SO_APPROVAL' },
        ],
      } } },
    });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'COMPOSITE' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    const box = await screen.findByTestId('parent-gst-type-children');
    expect(within(box).getAllByTestId('parent-gst-type-child')).toHaveLength(1);
    const group = within(box).getByTestId('parent-gst-type-unregistered');
    expect(group).toHaveTextContent('Not changed, invoiced without GST (no GSTIN of their own, Unregistered)');
    const items = within(group).getAllByTestId('parent-gst-type-unregistered-child');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('OUT-U1 · Store U1');
    expect(items[1]).toHaveTextContent('OUT-U2');
    expect(items[1]).toHaveTextContent('KYC not approved yet');
  });

  it('PGT22: only Unregistered children (none changed) → box shows just the "Not changed" group', async () => {
    stub({
      govReg: true,
      parents: [{ ...base, groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: true }],
      post: { ok: true, body: { success: true, data: {
        parentId: 'par-1', gstRegistrationType: 'REGULAR', previous: null, message: 'Saved.', updatedChildren: [],
        unregisteredChildren: [{ partnerId: 'u1', outletCode: 'OUT-U1', outletName: 'Store U1', gstRegistrationType: 'UNREGISTERED', kycApproved: true, kycStatus: 'APPROVED' }],
      } } },
    });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'REGULAR' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    const box = await screen.findByTestId('parent-gst-type-children');
    expect(within(box).queryAllByTestId('parent-gst-type-child')).toHaveLength(0);
    expect(box).not.toHaveTextContent('changed to follow the parent');
    expect(within(box).getAllByTestId('parent-gst-type-unregistered-child')).toHaveLength(1);
  });

  it('PGT20: no children changed → no list', async () => {
    stub({
      govReg: true,
      parents: [{ ...base, groupGstRegistrationType: null, groupTypeSource: null, parentTypeEditable: true }],
      post: { ok: true, body: { success: true, data: { parentId: 'par-1', gstRegistrationType: 'REGULAR', previous: null, message: 'Saved.', updatedChildren: [] } } },
    });
    render(<AdminParentsPage />);
    const row = await screen.findByTestId('parent-gst-row-par-1', undefined, LOAD);
    fireEvent.change(within(row).getByTestId('parent-gst-type-select'), { target: { value: 'REGULAR' } });
    fireEvent.click(within(row).getByTestId('parent-gst-type-save'));
    await screen.findByTestId('parent-gst-type-saved-message');
    expect(screen.queryByTestId('parent-gst-type-children')).toBeNull();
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
