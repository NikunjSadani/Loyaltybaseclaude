/// <reference types="vitest/globals" />
/**
 * /admin/visibility-audit — client Visibility Audit (Visibility campaigns). Role matrix (auditor vs head office vs
 * plain MIS / no grant vs switch-off tenant vs other roles), On hold badge + who held it, the review drawer (photos,
 * campaign form answers, history), reject reason required + re-take note, hold flow (reason required), conflict
 * ("someone else already decided") re-read, one decision per click, and error states.
 * Run: npx vitest run src/app/admin/visibility-audit
 */
import React from 'react';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AuditCaptureDetail, AuditQueueRow, AuditQueueResponse } from '@/lib/visibility-audit';

const session = vi.hoisted(() => ({ current: { role: 'MIS_USER', name: 'A', userId: 'me', canManageSchemes: false } as Record<string, unknown> }));
vi.mock('@/lib/admin-session', () => ({ useAdminSession: () => session.current }));

import Page from '../page';

const CAMPAIGNS_OFF = 'Visibility campaigns are not turned on for this client.';
const NO_GRANT =
  'You do not have Visibility Auditor access for this client. Head office can turn it on for you on the Auditor access screen.';

const row = (over: Partial<AuditQueueRow> = {}): AuditQueueRow => ({
  id: 'c1',
  outletId: 'o1',
  outletCode: 'OUT-1',
  outletName: 'Sharma Stores',
  state: 'Maharashtra',
  zone: 'West',
  windowKey: '2027-01-P1',
  month: '2027-01',
  campaignId: 'camp1',
  campaignName: 'Olive Jan push',
  status: 'SUBMITTED',
  reviewState: 'PENDING',
  reviewLabel: 'Waiting for review',
  hold: null,
  capturedAt: '2027-01-02T05:00:00.000Z',
  receivedAt: '2027-01-02T05:01:00.000Z',
  geoFenceOk: true,
  submittedBy: { name: 'Ravi', employeeCode: 'E1' },
  ...over,
});

const queue = (rows: AuditQueueRow[], counts: Partial<AuditQueueResponse['counts']> = {}): AuditQueueResponse => ({
  captures: rows,
  counts: { PENDING: 0, ON_HOLD: 0, APPROVED: 0, REJECTED: 0, CHANGES_REQUESTED: 0, ...counts },
  pagination: { page: 1, limit: 25, total: rows.length, pages: 1 },
});

const detail = (over: Partial<AuditCaptureDetail> = {}): AuditCaptureDetail => ({
  ...row(),
  formVersion: 2,
  formValues: { photo1: 'k1', shelf: 'Front', facings: 4 },
  fieldLabels: { shelf: 'Shelf position', facings: 'Facings count' },
  media: [
    { fieldId: 'photo1', key: 'k1', url: '/v1/visibility/audit/captures/media?key=k1', label: 'Shelf photo', geo: { lat: 19.1, lng: 72.8 }, fenceStatus: 'inside' },
  ],
  photoReviews: {},
  reviewHistory: [
    { id: 'h1', action: 'SUBMITTED', actionLabel: 'Submitted photos', reasonCode: null, reason: null, actorName: 'Ravi', actorRole: 'SALES_SO', createdAt: '2027-01-02T05:01:00.000Z' },
  ],
  campaign: { id: 'camp1', name: 'Olive Jan push', instructions: 'Shoot the end cap.', sampleImageUrls: [] },
  canApprove: true,
  canReject: true,
  canHold: true,
  readOnlyReason: null,
  monthEnded: false,
  ...over,
});

const ok = (data: unknown, status = 200) => ({ ok: true, status, json: async () => ({ success: true, data }) });
const fail = (message: string, status: number) => ({ ok: false, status, json: async () => ({ success: false, error: message }) });

type Handler = (url: string, init?: RequestInit) => unknown;
let fetchMock: ReturnType<typeof vi.fn>;
function route(h: Handler) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => h(url, init));
}
const calls = (pred: (url: string, init?: RequestInit) => boolean) =>
  fetchMock.mock.calls.filter(([u, i]) => pred(String(u), i as RequestInit | undefined));
const isList = (u: string) => u.startsWith('/api/visibility/audit/captures?') || u === '/api/visibility/audit/captures';

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  session.current = { role: 'MIS_USER', name: 'A', userId: 'me', canManageSchemes: false };
});
afterEach(() => vi.unstubAllGlobals());

const asRole = (role: string) => {
  session.current = { role, name: 'A', userId: 'me', canManageSchemes: false };
};

describe('/admin/visibility-audit — role matrix', () => {
  it.each(['GIFSY_STAFF', 'SALES_ASM'])('%s: a plain note, no API call', async (role) => {
    asRole(role);
    render(<Page />);
    expect(await screen.findByTestId('audit-role-note')).toHaveTextContent('for Visibility Auditors, head office and Gifsy admins');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('switch off (e.g. Bajaj): the server refusal is shown, no queue', async () => {
    asRole('CLIENT_ADMIN');
    route((u) => (isList(u) ? fail(CAMPAIGNS_OFF, 403) : fail('Visibility campaigns are not turned on for this client.', 403)));
    render(<Page />);
    expect(await screen.findByTestId('audit-refused')).toHaveTextContent(CAMPAIGNS_OFF);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('plain MIS user (no grant): the server refusal is shown, no queue', async () => {
    route(() => fail(NO_GRANT, 403));
    render(<Page />);
    expect(await screen.findByTestId('audit-refused')).toHaveTextContent(NO_GRANT);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('auditor: pending queue, no hold badge / Auditor access link, does not read the head-office campaign list', async () => {
    route((u) => (isList(u) ? ok(queue([row()], { PENDING: 1, ON_HOLD: 2 })) : fail('x', 500)));
    render(<Page />);
    expect(await screen.findByTestId('audit-row-c1')).toHaveTextContent('Sharma Stores');
    expect(screen.queryByTestId('audit-hold-badge')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Auditor access/ })).not.toBeInTheDocument();
    expect(calls((u) => u.startsWith('/api/visibility/campaigns')).length).toBe(0);
    expect(calls(isList)[0][0]).toContain('status=PENDING');
    // campaign options come from the queue for an auditor
    expect(await screen.findByRole('option', { name: 'Olive Jan push' })).toBeInTheDocument();
  });

  it('auditor: a held capture is read-only ("On hold — waiting for head office"), no decision buttons', async () => {
    const held = row({ reviewState: 'ON_HOLD', reviewLabel: 'On hold', hold: { heldAt: '2027-01-03T06:00:00.000Z', heldBy: { id: 'a2', name: 'Priya', role: 'MIS_USER' }, reason: 'Logo unclear' } });
    route((u) => {
      if (isList(u)) return ok(queue([held], { ON_HOLD: 1 }));
      if (u === '/api/visibility/audit/captures/c1')
        return ok({ capture: detail({ ...held, canApprove: false, canReject: false, canHold: false, readOnlyReason: 'On hold — waiting for head office' }) });
      return fail('x', 500);
    });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review Sharma Stores' }));
    const drawer = await screen.findByTestId('audit-drawer');
    expect(await within(drawer).findByTestId('drawer-readonly')).toHaveTextContent('On hold — waiting for head office');
    expect(within(drawer).getByTestId('drawer-hold')).toHaveTextContent('Put on hold by Priya (Visibility Auditor)');
    expect(within(drawer).queryByRole('button', { name: /Approve/ })).not.toBeInTheDocument();
    expect(within(drawer).queryByTestId('audit-actions')).not.toBeInTheDocument();
  });

  it('head office: loud On hold badge, who held it on the row, badge opens the On hold list, Auditor access link', async () => {
    asRole('CLIENT_ADMIN');
    const held = row({ id: 'c9', reviewState: 'ON_HOLD', reviewLabel: 'On hold', hold: { heldAt: '2027-01-03T06:00:00.000Z', heldBy: { id: 'a2', name: 'Priya', role: 'MIS_USER' }, reason: 'Logo unclear' } });
    route((u) => {
      if (u.startsWith('/api/visibility/campaigns')) return ok({ campaigns: [{ id: 'camp1', name: 'Olive Jan push', statusLabel: 'Live' }], pagination: {} });
      if (isList(u)) return u.includes('status=ON_HOLD') ? ok(queue([held], { PENDING: 1, ON_HOLD: 3 })) : ok(queue([row()], { PENDING: 1, ON_HOLD: 3 }));
      return fail('x', 500);
    });
    render(<Page />);
    const badge = await screen.findByTestId('audit-hold-badge');
    expect(badge).toHaveTextContent('3 on hold — waiting for you');
    expect(screen.getByRole('link', { name: /Auditor access/ })).toHaveAttribute('href', '/admin/visibility-audit/access');
    expect(await screen.findByRole('option', { name: 'Olive Jan push (Live)' })).toBeInTheDocument();
    fireEvent.click(badge);
    expect(await screen.findByTestId('audit-row-hold-c9')).toHaveTextContent('By Priya (Visibility Auditor)');
    expect(screen.getByTestId('audit-row-hold-c9')).toHaveTextContent('Logo unclear');
    expect(screen.getByRole('button', { name: /^On hold/, pressed: true })).toBeInTheDocument();
  });

  it('head office: a held capture can be approved (no hold button)', async () => {
    asRole('CLIENT_ADMIN');
    const held = row({ reviewState: 'ON_HOLD', reviewLabel: 'On hold', hold: { heldAt: '2027-01-03T06:00:00.000Z', heldBy: { id: 'a2', name: 'Priya', role: 'MIS_USER' }, reason: 'Logo unclear' } });
    let approved = false;
    route((u, init) => {
      if (u.startsWith('/api/visibility/campaigns')) return ok({ campaigns: [] });
      if (isList(u)) return ok(queue([held], { ON_HOLD: 1 }));
      if (u === '/api/visibility/audit/captures/c1/approve' && init?.method === 'POST') {
        approved = true;
        return ok({ capture: row({ status: 'APPROVED', reviewState: 'APPROVED', reviewLabel: 'Approved' }), warnings: [] });
      }
      if (u === '/api/visibility/audit/captures/c1')
        return ok({
          capture: approved
            ? detail({ status: 'APPROVED', reviewState: 'APPROVED', reviewLabel: 'Approved', canApprove: false, canReject: false, canHold: false, readOnlyReason: 'This capture is approved — nothing left to review.' })
            : detail({ ...held, canHold: false }),
        });
      return fail('x', 500);
    });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review Sharma Stores' }));
    const drawer = await screen.findByTestId('audit-drawer');
    const approve = await within(drawer).findByRole('button', { name: 'Approve' });
    expect(within(drawer).queryByRole('button', { name: 'Put on hold' })).not.toBeInTheDocument();
    fireEvent.click(approve);
    expect(await within(drawer).findByTestId('drawer-notice')).toHaveTextContent('Approved.');
    expect(await within(drawer).findByTestId('drawer-readonly')).toHaveTextContent('approved');
    await waitFor(() => expect(calls(isList).length).toBeGreaterThanOrEqual(2)); // the queue re-read quietly
  });
});

describe('/admin/visibility-audit — review drawer', () => {
  const setup = (decisions: Handler = () => fail('x', 500)) => {
    route((u, init) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (init?.method === 'POST') return decisions(u, init);
      if (u === '/api/visibility/audit/captures/c1') return ok({ capture: detail() });
      return fail('x', 500);
    });
    render(<Page />);
  };
  const open = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Review Sharma Stores' }));
    const drawer = await screen.findByTestId('audit-drawer');
    await within(drawer).findByRole('button', { name: 'Approve' });
    return drawer;
  };

  it('shows photos (same-origin audit media), per-photo geotag, campaign form answers with labels, instructions, history', async () => {
    setup();
    const drawer = await open();
    const img = within(drawer).getByRole('img', { name: /Shelf photo/ });
    expect(img).toHaveAttribute('src', '/api/visibility/audit/captures/media?key=k1');
    expect(within(drawer).getByTestId('audit-photo-photo1')).toHaveTextContent('19.10000, 72.80000');
    expect(within(drawer).getByTestId('audit-photo-photo1')).toHaveTextContent('In fence');
    const answers = within(drawer).getByTestId('audit-answers');
    expect(answers).toHaveTextContent('Shelf position');
    expect(answers).toHaveTextContent('Front');
    expect(answers).toHaveTextContent('Facings count');
    expect(answers).not.toHaveTextContent('k1'); // photo field is not repeated as an answer
    expect(drawer).toHaveTextContent('campaign form v2');
    expect(drawer).toHaveTextContent('Shoot the end cap.');
    expect(within(drawer).getByTestId('audit-history')).toHaveTextContent('Ravi · Submitted photos');
  });

  it('reject: a reason is required (no request without one); the re-take note is shown; the reason code is sent', async () => {
    setup((u) => (u.endsWith('/reject') ? ok({ capture: row({ status: 'REJECTED' }), warnings: [], retakePossible: true }) : fail('x', 500)));
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject' }));
    expect(within(drawer).getByTestId('audit-reject-note')).toHaveTextContent('The rep will be asked to take the photos again');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject capture' }));
    expect(await within(drawer).findByRole('alert')).toHaveTextContent('Choose a reason for the rejection.');
    expect(calls((u, i) => u.endsWith('/reject') && i?.method === 'POST').length).toBe(0);
    fireEvent.change(within(drawer).getByLabelText('Reason for rejecting (required)'), { target: { value: 'BLURRY' } });
    fireEvent.change(within(drawer).getByLabelText('Note for the rep (optional)'), { target: { value: ' too dark ' } });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject capture' }));
    expect(await within(drawer).findByTestId('drawer-notice')).toHaveTextContent('the rep has been asked to take the photos again');
    const [, init] = calls((u) => u.endsWith('/reject'))[0];
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ reasonCode: 'BLURRY', reason: 'too dark' });
  });

  it('reject after the month ended: warns before, and the server warning is shown loudly after', async () => {
    route((u, init) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (init?.method === 'POST')
        return ok({ capture: row({ status: 'REJECTED' }), warnings: ['The month for this capture has ended — the rep can no longer re-take it.'], retakePossible: false });
      return ok({ capture: detail({ monthEnded: true }) });
    });
    render(<Page />);
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject' }));
    expect(within(drawer).getByTestId('audit-reject-note')).toHaveTextContent('the rep can no longer re-take it');
    fireEvent.change(within(drawer).getByLabelText('Reason for rejecting (required)'), { target: { value: 'WRONG_OUTLET' } });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Reject capture' }));
    const notice = await within(drawer).findByTestId('drawer-notice');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent('can no longer re-take it');
  });

  it('hold: a reason is required; with one it is sent and head office is said to decide', async () => {
    setup((u) => (u.endsWith('/hold') ? ok({ capture: row({ reviewState: 'ON_HOLD' }), warnings: [] }) : fail('x', 500)));
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Put on hold' }));
    const submit = within(drawer).getAllByRole('button', { name: 'Put on hold' }).at(-1)!;
    fireEvent.click(submit);
    expect(await within(drawer).findByRole('alert')).toHaveTextContent('Please give a reason for putting this capture on hold.');
    expect(calls((u) => u.endsWith('/hold')).length).toBe(0);
    fireEvent.change(within(drawer).getByLabelText('Why put it on hold? (required)'), { target: { value: 'Logo unclear' } });
    fireEvent.click(within(drawer).getAllByRole('button', { name: 'Put on hold' }).at(-1)!);
    expect(await within(drawer).findByTestId('drawer-notice')).toHaveTextContent('head office has been told');
    const [, init] = calls((u) => u.endsWith('/hold'))[0];
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ reason: 'Logo unclear' });
  });

  it('conflict: someone else already decided → says so, re-reads the capture and the queue', async () => {
    let decidedElsewhere = false;
    route((u, init) => {
      if (isList(u)) return ok(queue([row()], { PENDING: 1 }));
      if (init?.method === 'POST') {
        decidedElsewhere = true;
        return fail('This capture has already been reviewed. Refresh to see the latest.', 400);
      }
      return ok({
        capture: decidedElsewhere
          ? detail({ status: 'APPROVED', reviewState: 'APPROVED', reviewLabel: 'Approved', canApprove: false, canReject: false, canHold: false, readOnlyReason: 'This capture is approved — nothing left to review.' })
          : detail(),
      });
    });
    render(<Page />);
    const drawer = await open();
    const listReadsBefore = calls(isList).length;
    fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    const notice = await within(drawer).findByTestId('drawer-notice');
    expect(notice).toHaveTextContent('Someone else has already acted on this capture');
    expect(notice).toHaveTextContent('already been reviewed');
    expect(await within(drawer).findByTestId('drawer-state')).toHaveTextContent('Approved');
    expect(within(drawer).queryByTestId('audit-actions')).not.toBeInTheDocument();
    await waitFor(() => expect(calls(isList).length).toBeGreaterThan(listReadsBefore));
  });

  it('409 (capture changed) is treated as a conflict too', async () => {
    setup(() => fail('This capture changed while you were looking at it. Reload to see the latest.', 409));
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    expect(await within(drawer).findByTestId('drawer-notice')).toHaveTextContent('Someone else has already acted on this capture');
  });

  it('one decision per click: a fast double click sends one request and the buttons are disabled meanwhile', async () => {
    let release: (v: unknown) => void = () => undefined;
    setup(() => new Promise((r) => { release = r; }));
    const drawer = await open();
    const approve = within(drawer).getByRole('button', { name: 'Approve' });
    fireEvent.click(approve);
    fireEvent.click(approve);
    await waitFor(() => expect(within(drawer).getByRole('button', { name: 'Reject' })).toBeDisabled());
    expect(calls((u) => u.endsWith('/approve')).length).toBe(1);
    release(ok({ capture: row({ status: 'APPROVED' }), warnings: [] }));
    expect(await within(drawer).findByTestId('drawer-notice')).toBeInTheDocument();
  });

  it('an unexpected refusal says nothing was changed, with the server words', async () => {
    setup(() => fail('You do not have Visibility Auditor access for this client.', 403));
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    expect(await within(drawer).findByTestId('drawer-notice')).toHaveTextContent('Nothing was changed: You do not have Visibility Auditor access');
  });

  it('approve with a server warning (required photo missing) shows the warning loudly', async () => {
    setup(() => ok({ capture: row(), warnings: ['A required photo is missing — the capture is still waiting for review until the rep adds it.'] }));
    const drawer = await open();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Approve' }));
    const notice = await within(drawer).findByTestId('drawer-notice');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent('A required photo is missing');
  });
});

describe('/admin/visibility-audit — list states', () => {
  it('load error: says so with Retry, and Retry re-reads', async () => {
    let n = 0;
    route((u) => {
      if (!isList(u)) return fail('x', 500);
      n += 1;
      return n === 1 ? fail('Something went wrong (error 500). Please try again.', 500) : ok(queue([row()], { PENDING: 1 }));
    });
    render(<Page />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load the captures");
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('audit-row-c1')).toBeInTheDocument();
  });

  it('empty: plain words, says when filters are the reason', async () => {
    route((u) => (isList(u) ? ok(queue([])) : fail('x', 500)));
    render(<Page />);
    expect(await screen.findByTestId('audit-empty')).toHaveTextContent('No captures in “Waiting for review”.');
    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2026-12' } });
    await waitFor(() => expect(calls((u) => u.includes('month=2026-12')).length).toBe(1));
    expect(await screen.findByTestId('audit-empty')).toHaveTextContent('match these filters');
  });

  it('text filters apply on Apply (state / zone / outlet search go to the server)', async () => {
    route((u) => (isList(u) ? ok(queue([row()], { PENDING: 1 })) : fail('x', 500)));
    render(<Page />);
    await screen.findByTestId('audit-row-c1');
    fireEvent.change(screen.getByLabelText('State'), { target: { value: 'Goa' } });
    fireEvent.change(screen.getByLabelText('Zone'), { target: { value: 'West' } });
    fireEvent.change(screen.getByLabelText('Outlet code or name'), { target: { value: 'OUT' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(calls((u) => u.includes('state=Goa') && u.includes('zone=West') && u.includes('q=OUT')).length).toBe(1));
  });
});
